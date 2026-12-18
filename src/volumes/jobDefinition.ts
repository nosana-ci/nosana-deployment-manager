import type {
  ContainerRun,
  JobDefinition,
  S3VolumeDefinition,
  Volume,
  VolumeDefinition,
  VolumeDefinitions,
} from "@nosana/kit";

import type { VolumeOpTarget } from "../types/index.js";
import { resolveVolumeOps } from "./resolveOps.js";

/** A volume attached to a deployment, as its jobs receive it. */
export type DeploymentVolumeEntry = {
  name: string;
  volume: S3VolumeDefinition;
  ops?: readonly VolumeOpTarget[];
};

/** Type guard for persistent S3 volume declarations in `JobDefinition.volumes`. */
export function isS3VolumeDefinition(value: unknown): value is S3VolumeDefinition {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    (value as { type?: unknown }).type === "s3"
  );
}

/**
 * Splits persistent S3 volume configs out of top-level `jobDefinition.volumes`.
 * Local volume declarations (`type: "local"`) and every op-level `op.args.volumes`
 * mount remain untouched on the revision's `job_definition`.
 */
export function extractS3Volumes(jobDefinition: JobDefinition): {
  jobDefinition: JobDefinition;
  volumes: Record<string, S3VolumeDefinition>;
} {
  const declared = jobDefinition.volumes;
  if (!declared) return { jobDefinition, volumes: {} };

  const extracted: Record<string, S3VolumeDefinition> = {};
  const remaining: VolumeDefinitions = {};

  for (const [name, definition] of Object.entries(declared)) {
    if (isS3VolumeDefinition(definition)) {
      extracted[name] = definition;
    } else {
      remaining[name] = definition;
    }
  }

  if (Object.keys(extracted).length === 0) {
    return { jobDefinition, volumes: {} };
  }

  const rest = { ...jobDefinition };
  delete rest.volumes;
  const cleaned: JobDefinition =
    Object.keys(remaining).length > 0 ? { ...rest, volumes: remaining } : rest;

  return { jobDefinition: cleaned, volumes: extracted };
}

/** Returns `jobDefinition` with all `type: "s3"` top-level volume declarations removed. */
export function stripS3Volumes(jobDefinition: JobDefinition): JobDefinition {
  return extractS3Volumes(jobDefinition).jobDefinition;
}

/**
 * The job definition a deployment's job runs: `jobDefinition` with each
 * deployment volume declared in `volumes` (beside any `type: "local"` ones) and
 * mounted through `op.args.volumes` in every operation `resolveVolumeOps` gives
 * it, so the job's containers have their volumes from the moment they start.
 * Returns `jobDefinition` itself when the deployment has no volumes.
 */
export function injectDeploymentVolumes(
  jobDefinition: JobDefinition,
  entries: readonly DeploymentVolumeEntry[]
): JobDefinition {
  if (entries.length === 0) return jobDefinition;

  const declared: Record<string, VolumeDefinition> = { ...(jobDefinition.volumes ?? {}) };
  for (const { name, volume } of entries) declared[name] = volume;

  const mountsByOp = resolveDeploymentMountsByOp(jobDefinition, entries);
  return {
    ...jobDefinition,
    volumes: declared as VolumeDefinitions,
    ops: jobDefinition.ops.map((op) => {
      const mounts = mountsByOp.get(op.id);
      if (op.type !== "container/run" || !mounts) return op;
      const args = op.args as ContainerRun;
      return { ...op, args: { ...args, volumes: [...(args.volumes ?? []), ...mounts] } };
    }),
  };
}

/** The `op.args.volumes` entries the deployment's volumes add to each operation of `jobDefinition`. */
export function resolveDeploymentMountsByOp(
  jobDefinition: JobDefinition,
  entries: ReadonlyArray<Pick<DeploymentVolumeEntry, "name" | "ops">>
): Map<string, Volume[]> {
  const mountsByOp = new Map<string, Volume[]>();
  for (const { name, ops } of entries) {
    for (const { id, target, readonly } of resolveVolumeOps(name, ops, jobDefinition)) {
      mountsByOp.set(id, [...(mountsByOp.get(id) ?? []), { name, dest: target, readonly }]);
    }
  }
  return mountsByOp;
}

/** Returns true when `jobDefinition.volumes` contains at least one S3 volume. */
export function hasS3Volumes(jobDefinition: JobDefinition | undefined): boolean {
  const declared = jobDefinition?.volumes;
  if (!declared) return false;
  return Object.values(declared).some(isS3VolumeDefinition);
}

/**
 * Combines inline `job_definition.volumes` S3 entries with top-level `volumes`
 * from a create request. Top-level entries override inline entries of the same name.
 */
export function mergeTopLevelVolumes(
  inlineVolumes: Readonly<Record<string, S3VolumeDefinition>>,
  topLevelVolumes?: Readonly<Record<string, S3VolumeDefinition>>
): Record<string, S3VolumeDefinition> {
  if (!topLevelVolumes) return { ...inlineVolumes };
  return { ...inlineVolumes, ...topLevelVolumes };
}
