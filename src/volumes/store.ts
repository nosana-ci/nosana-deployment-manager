import crypto from "node:crypto";

import type { ClientSession } from "mongodb";
import type { S3VolumeDefinition } from "@nosana/kit";

import {
  VolumeProvider,
  VolumeType,
  type Collections,
  type DeploymentVolumeDocument,
  type VolumeDocument,
  type VolumeOpTarget,
} from "../types/index.js";
import { decryptS3VolumeConfig, encryptS3VolumeConfig } from "./crypto.js";

export type VolumeCollections = Pick<Collections, "volumes" | "deployment_volumes">;

export type HydratedDeploymentVolume = {
  binding: DeploymentVolumeDocument;
  volume: VolumeDocument;
};

export type DecryptedDeploymentVolume = {
  name: string;
  volume: S3VolumeDefinition;
  ops?: VolumeOpTarget[];
};

export class VolumeAlreadyExistsError extends Error {
  constructor(name: string) {
    super(`Volume "${name}" is already attached to this deployment.`);
    this.name = "VolumeAlreadyExistsError";
  }
}

/** Lists attachment bindings for `deploymentId` without fetching `volumes` documents. */
export async function listDeploymentVolumeBindings(
  db: Pick<Collections, "deployment_volumes">,
  deploymentId: string,
  session?: ClientSession
): Promise<DeploymentVolumeDocument[]> {
  if (!db.deployment_volumes?.find) return [];
  const opts = session ? { session } : undefined;
  return db.deployment_volumes.find({ deployment: deploymentId }, opts).sort({ name: 1 }).toArray();
}

/** Lists all volumes attached to `deploymentId`, sorted by logical volume name. */
export async function listDeploymentVolumes(
  db: VolumeCollections,
  deploymentId: string,
  session?: ClientSession
): Promise<HydratedDeploymentVolume[]> {
  const bindings = await listDeploymentVolumeBindings(db, deploymentId, session);
  if (bindings.length === 0) return [];

  const opts = session ? { session } : undefined;
  const volumeIds = [...new Set(bindings.map((b) => b.volume_id))];
  const volumes = await db.volumes.find({ id: { $in: volumeIds } }, opts).toArray();
  const byId = new Map(volumes.map((v) => [v.id, v]));

  const hydrated: HydratedDeploymentVolume[] = [];
  for (const binding of bindings) {
    const volume = byId.get(binding.volume_id);
    if (volume) hydrated.push({ binding, volume });
  }
  return hydrated;
}

/** Loads and decrypts every volume attached to `deploymentId` with its optional `ops`. */
export async function loadDeploymentVolumeEntries(
  db: VolumeCollections,
  deploymentId: string
): Promise<DecryptedDeploymentVolume[]> {
  const hydrated = await listDeploymentVolumes(db, deploymentId);
  return hydrated.map(({ binding, volume }) => ({
    name: binding.name,
    volume: decryptS3VolumeConfig(volume.config),
    ...(binding.ops !== undefined && { ops: binding.ops }),
  }));
}

/** Attaches a new BYO S3 volume to a deployment. Throws `VolumeAlreadyExistsError` on conflict. */
export async function attachDeploymentVolume(
  db: VolumeCollections,
  input: {
    deployment: string;
    owner: string;
    name: string;
    volume: S3VolumeDefinition;
    ops?: VolumeOpTarget[];
    now: Date;
  },
  session?: ClientSession
): Promise<HydratedDeploymentVolume> {
  const opts = session ? { session } : undefined;
  const existing = await db.deployment_volumes.findOne(
    { deployment: input.deployment, name: input.name },
    opts
  );
  if (existing) throw new VolumeAlreadyExistsError(input.name);

  const volumeDoc = buildByoVolumeDoc(crypto.randomUUID(), input.owner, input.volume, input.now);
  const bindingDoc: DeploymentVolumeDocument = {
    deployment: input.deployment,
    owner: input.owner,
    name: input.name,
    volume_id: volumeDoc.id,
    ...(input.ops !== undefined && { ops: input.ops }),
    created_at: input.now,
    updated_at: input.now,
  };

  try {
    await db.volumes.insertOne(volumeDoc, opts);
    await db.deployment_volumes.insertOne(bindingDoc, opts);
  } catch (error) {
    if ((error as { code?: number }).code === 11000) {
      throw new VolumeAlreadyExistsError(input.name);
    }
    throw error;
  }

  return { binding: bindingDoc, volume: volumeDoc };
}

/** Updates an attached volume's encrypted config and/or `ops` in place. */
export async function updateDeploymentVolume(
  db: VolumeCollections,
  input: {
    deployment: string;
    name: string;
    volume?: S3VolumeDefinition;
    ops?: VolumeOpTarget[];
    now: Date;
  },
  session?: ClientSession
): Promise<HydratedDeploymentVolume | null> {
  const opts = session ? { session } : undefined;
  const binding = await db.deployment_volumes.findOne(
    { deployment: input.deployment, name: input.name },
    opts
  );
  if (!binding) return null;

  const existingVolume = await db.volumes.findOne({ id: binding.volume_id }, opts);
  if (!existingVolume) return null;

  const nextConfig = input.volume ? encryptS3VolumeConfig(input.volume) : existingVolume.config;
  if (input.volume) {
    await db.volumes.updateOne(
      { id: binding.volume_id },
      { $set: { config: nextConfig, updated_at: input.now } },
      opts
    );
  }

  const bindingSet: Partial<DeploymentVolumeDocument> = {
    updated_at: input.now,
    ...(input.ops !== undefined && { ops: input.ops }),
  };
  await db.deployment_volumes.updateOne(
    { deployment: input.deployment, name: input.name },
    { $set: bindingSet },
    opts
  );

  return {
    binding: { ...binding, ...bindingSet },
    volume: {
      ...existingVolume,
      config: nextConfig,
      updated_at: input.volume ? input.now : existingVolume.updated_at,
    },
  };
}

/** Detaches a volume from a deployment and cleans up the `volumes` doc if BYO and unreferenced. */
export async function detachDeploymentVolume(
  db: VolumeCollections,
  deploymentId: string,
  name: string,
  session?: ClientSession
): Promise<boolean> {
  const opts = session ? { session } : undefined;
  const binding = await db.deployment_volumes.findOne({ deployment: deploymentId, name }, opts);
  if (!binding) return false;

  await db.deployment_volumes.deleteOne({ deployment: deploymentId, name }, opts);
  await cleanupUnreferencedByoVolumes(db, [binding.volume_id], session);
  return true;
}

/** Deletes any BYO `volumes` docs that no longer have a `deployment_volumes` binding. */
export async function cleanupUnreferencedByoVolumes(
  db: VolumeCollections,
  volumeIds: readonly string[],
  session?: ClientSession
): Promise<void> {
  if (volumeIds.length === 0) return;
  const opts = session ? { session } : undefined;

  const stillReferenced = session
    ? await db.deployment_volumes.distinct(
        "volume_id",
        { volume_id: { $in: [...volumeIds] } },
        { session }
      )
    : await db.deployment_volumes.distinct("volume_id", { volume_id: { $in: [...volumeIds] } });
  const referencedSet = new Set(stillReferenced);
  const orphanIds = volumeIds.filter((id) => !referencedSet.has(id));
  if (orphanIds.length === 0) return;

  await db.volumes.deleteMany({ id: { $in: orphanIds }, provider: VolumeProvider.BYO }, opts);
}

/** Builds a new encrypted BYO S3 `VolumeDocument`. */
export function buildByoVolumeDoc(
  id: string,
  owner: string,
  definition: S3VolumeDefinition,
  now: Date
): VolumeDocument {
  return {
    id,
    owner,
    provider: VolumeProvider.BYO,
    type: VolumeType.S3,
    config: encryptS3VolumeConfig(definition),
    created_at: now,
    updated_at: now,
  };
}
