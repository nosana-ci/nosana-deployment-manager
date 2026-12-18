import type { JobDefinition } from "@nosana/kit";

import type { VolumeOpTarget } from "../types/index.js";
import { isStagingPathConflict } from "./validate.js";

/** Matches the node's `DEFAULT_MAX_HOT_VOLUMES` per job. */
export const MAX_HOT_VOLUMES_PER_DEPLOYMENT = 10;

export type OpEligibilityContext = {
  validOpIds: Set<string>;
  stagingSkippedOpIds: Set<string>;
};

export type ResolvedOpMountTarget = {
  id: string;
  target: string;
  readonly: boolean;
};

/**
 * Mirrors the node's `collectOpContext`: returns `container/run` op IDs eligible
 * for dynamic `/mnt/nosana/volumes` mounting and those skipped because they
 * explicitly mount `/mnt/nosana/volumes` (or a subpath beneath it).
 */
export function collectEligibleOpIds(definition?: JobDefinition): OpEligibilityContext {
  const validOpIds = new Set<string>();
  const stagingSkippedOpIds = new Set<string>();

  if (!definition || !Array.isArray(definition.ops)) {
    return { validOpIds, stagingSkippedOpIds };
  }

  for (const op of definition.ops) {
    if (op.type !== "container/run" || typeof op.id !== "string" || op.id.length === 0) {
      continue;
    }
    const opVolumes = (op.args as { volumes?: Array<{ dest?: string }> } | undefined)?.volumes;
    const conflictsStaging = opVolumes?.some(
      (vol) => typeof vol.dest === "string" && isStagingPathConflict(vol.dest)
    );
    if (conflictsStaging) stagingSkippedOpIds.add(op.id);
    else validOpIds.add(op.id);
  }

  return { validOpIds, stagingSkippedOpIds };
}

/** Returns every volume name referenced by any `container/run` op's `args.volumes`. */
export function collectReferencedOpVolumeNames(definition?: JobDefinition): Set<string> {
  const names = new Set<string>();
  if (!definition || !Array.isArray(definition.ops)) return names;

  for (const op of definition.ops) {
    if (op.type !== "container/run") continue;
    const opVolumes = (op.args as { volumes?: Array<{ name?: string }> } | undefined)?.volumes;
    for (const vol of opVolumes ?? []) {
      if (typeof vol.name === "string" && vol.name.length > 0) names.add(vol.name);
    }
  }
  return names;
}

/** Returns op IDs in `definition` that already declare `volumeName` in `op.args.volumes`. */
export function collectOpsMountingVolume(
  definition: JobDefinition | undefined,
  volumeName: string
): Set<string> {
  const opIds = new Set<string>();
  if (!definition || !Array.isArray(definition.ops)) return opIds;

  for (const op of definition.ops) {
    if (op.type !== "container/run" || typeof op.id !== "string") continue;
    const opVolumes = (op.args as { volumes?: Array<{ name?: string }> } | undefined)?.volumes;
    if (opVolumes?.some((vol) => vol.name === volumeName)) {
      opIds.add(op.id);
    }
  }
  return opIds;
}

/**
 * Resolves the `ops` array sent to the node's `POST /volumes` route.
 * - When explicit `ops` are provided, filters to eligible ops in `definition` (if given)
 *   and fills defaults (`target = volumeName`, `readonly = false`).
 * - When `ops` are omitted, returns `[]` if any op in `definition` already mounts
 *   `volumeName` via `op.args.volumes` (avoiding two independent rclone caches over
 *   the same bucket in one job); otherwise targets every eligible `container/run` op.
 */
export function resolveHotMountOps(
  volumeName: string,
  explicitOps: readonly VolumeOpTarget[] | undefined,
  definition?: JobDefinition
): ResolvedOpMountTarget[] {
  const { validOpIds } = collectEligibleOpIds(definition);

  if (explicitOps && explicitOps.length > 0) {
    const filtered = definition
      ? explicitOps.filter((entry) => validOpIds.has(entry.id))
      : explicitOps;
    return filtered.map((entry) => ({
      id: entry.id,
      target: entry.target ?? volumeName,
      readonly: entry.readonly === true,
    }));
  }

  if (collectOpsMountingVolume(definition, volumeName).size > 0) {
    return [];
  }
  return [...validOpIds].map((id) => ({
    id,
    target: volumeName,
    readonly: false,
  }));
}

type VolumeBindingLike = {
  name: string;
  ops?: readonly VolumeOpTarget[];
};

/** Counts how many volume bindings require hot-mounting for `definition`. */
export function countHotVolumes(
  bindings: readonly VolumeBindingLike[],
  definition?: JobDefinition
): number {
  let count = 0;
  for (const { name, ops } of bindings) {
    if (resolveHotMountOps(name, ops, definition).length > 0) count += 1;
  }
  return count;
}

/** Returns true when at least one volume binding requires hot-mounting for `definition`. */
export function hasAnyHotVolumes(
  bindings: readonly VolumeBindingLike[],
  definition?: JobDefinition
): boolean {
  return bindings.some(({ name, ops }) => resolveHotMountOps(name, ops, definition).length > 0);
}
