import crypto from "node:crypto";

import type { ClientSession } from "mongodb";
import type { S3VolumeDefinition } from "@nosana/kit";

import type { DeploymentVolumeDocument, VolumeDocument } from "../types/index.js";
import { encryptS3VolumeConfig } from "./crypto.js";
import {
  buildByoVolumeDoc,
  cleanupUnreferencedByoVolumes,
  listDeploymentVolumes,
  type VolumeCollections,
} from "./store.js";

/** Inserts initial BYO S3 volumes extracted during deployment creation. */
export async function insertDeploymentVolumes(
  db: VolumeCollections,
  input: {
    deployment: string;
    owner: string;
    volumes: Readonly<Record<string, S3VolumeDefinition>>;
    created_at: Date;
  },
  session?: ClientSession
): Promise<void> {
  const entries = Object.entries(input.volumes);
  if (entries.length === 0) return;

  const volumeDocs: VolumeDocument[] = [];
  const bindingDocs: DeploymentVolumeDocument[] = [];
  for (const [name, definition] of entries) {
    const id = crypto.randomUUID();
    volumeDocs.push(buildByoVolumeDoc(id, input.owner, definition, input.created_at));
    bindingDocs.push({
      deployment: input.deployment,
      owner: input.owner,
      name,
      volume_id: id,
      created_at: input.created_at,
      updated_at: input.created_at,
    });
  }

  const opts = session ? { session } : undefined;
  await db.volumes.insertMany(volumeDocs, opts);
  await db.deployment_volumes.insertMany(bindingDocs, opts);
}

/**
 * Upserts BYO S3 volumes extracted from a new revision by `(deployment, name)`:
 * existing names have their encrypted config updated in place, new names are
 * inserted, and untouched names already on the deployment stay as they are.
 */
export async function upsertDeploymentVolumes(
  db: VolumeCollections,
  input: {
    deployment: string;
    owner: string;
    volumes: Readonly<Record<string, S3VolumeDefinition>>;
    now: Date;
  },
  session?: ClientSession
): Promise<void> {
  const entries = Object.entries(input.volumes);
  if (entries.length === 0) return;

  const opts = session ? { session } : undefined;
  for (const [name, definition] of entries) {
    const existing = await db.deployment_volumes.findOne(
      { deployment: input.deployment, name },
      opts
    );
    if (existing) {
      await db.volumes.updateOne(
        { id: existing.volume_id },
        { $set: { config: encryptS3VolumeConfig(definition), updated_at: input.now } },
        opts
      );
      await db.deployment_volumes.updateOne(
        { deployment: input.deployment, name },
        { $set: { updated_at: input.now } },
        opts
      );
    } else {
      const id = crypto.randomUUID();
      await db.volumes.insertOne(buildByoVolumeDoc(id, input.owner, definition, input.now), opts);
      await db.deployment_volumes.insertOne(
        {
          deployment: input.deployment,
          owner: input.owner,
          name,
          volume_id: id,
          created_at: input.now,
          updated_at: input.now,
        },
        opts
      );
    }
  }
}

/** Deletes all volume attachments for a deployment and cleans up unreferenced BYO volume docs. */
export async function deleteAllDeploymentVolumes(
  db: VolumeCollections,
  deploymentId: string,
  session?: ClientSession
): Promise<void> {
  const opts = session ? { session } : undefined;
  const bindings = await db.deployment_volumes
    .find({ deployment: deploymentId }, { projection: { volume_id: 1 }, ...opts })
    .toArray();
  if (bindings.length === 0) return;

  await db.deployment_volumes.deleteMany({ deployment: deploymentId }, opts);
  await cleanupUnreferencedByoVolumes(
    db,
    [...new Set(bindings.map((b) => b.volume_id))],
    session
  );
}

/** Copies all volumes from `sourceDeployment` to `targetDeployment` (cloning BYO volume docs). */
export async function duplicateDeploymentVolumes(
  db: VolumeCollections,
  input: {
    sourceDeployment: string;
    targetDeployment: string;
    owner: string;
    created_at: Date;
  },
  session?: ClientSession
): Promise<void> {
  const hydrated = await listDeploymentVolumes(db, input.sourceDeployment, session);
  if (hydrated.length === 0) return;

  const opts = session ? { session } : undefined;
  const newVolumes: VolumeDocument[] = [];
  const newBindings: DeploymentVolumeDocument[] = [];

  for (const { binding, volume } of hydrated) {
    const id = crypto.randomUUID();
    newVolumes.push({
      id,
      owner: input.owner,
      provider: volume.provider,
      type: volume.type,
      config: volume.config,
      created_at: input.created_at,
      updated_at: input.created_at,
    });
    newBindings.push({
      deployment: input.targetDeployment,
      owner: input.owner,
      name: binding.name,
      volume_id: id,
      ...(binding.ops !== undefined && { ops: binding.ops }),
      created_at: input.created_at,
      updated_at: input.created_at,
    });
  }

  await db.volumes.insertMany(newVolumes, opts);
  await db.deployment_volumes.insertMany(newBindings, opts);
}
