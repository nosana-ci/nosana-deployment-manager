import { defaultVolumeTarget, type JobDefinition } from "@nosana/kit";

import type { VolumeOpTarget } from "../types/index.js";

/** Matches the node's cap on cloud volumes per job. */
export const MAX_VOLUMES_PER_JOB = 10;

/** Where one operation sees a deployment volume. */
export type ResolvedOpMountTarget = {
  id: string;
  target: string;
  readonly: boolean;
};

/** IDs of the `container/run` operations in `definition`, the only ones that take volumes. */
export function collectContainerOpIds(definition?: JobDefinition): Set<string> {
  const opIds = new Set<string>();
  for (const op of definition?.ops ?? []) {
    if (op.type === "container/run" && typeof op.id === "string" && op.id.length > 0) {
      opIds.add(op.id);
    }
  }
  return opIds;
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

/**
 * Where each operation of `definition` sees the deployment volume
 * `volumeName`: the given `explicitOps` that name an operation in
 * `definition`, at the volume's default target unless one is given, or, when
 * `explicitOps` is omitted, every `container/run` operation at the default
 * target. A volume the definition already mounts in one of its operations
 * itself is left to the definition and resolves to no operations.
 */
export function resolveVolumeOps(
  volumeName: string,
  explicitOps: readonly VolumeOpTarget[] | undefined,
  definition?: JobDefinition
): ResolvedOpMountTarget[] {
  const containerOpIds = collectContainerOpIds(definition);
  if (explicitOps && explicitOps.length > 0) {
    return explicitOps
      .filter((entry) => !definition || containerOpIds.has(entry.id))
      .map((entry) => ({
        id: entry.id,
        target: entry.target ?? defaultVolumeTarget(volumeName),
        readonly: entry.readonly === true,
      }));
  }
  if (collectReferencedOpVolumeNames(definition).has(volumeName)) return [];
  return [...containerOpIds].map((id) => ({ id, target: defaultVolumeTarget(volumeName), readonly: false }));
}

/**
 * How many of the deployment's volumes a job running `definition` mounts: the
 * ones its operations mount themselves and the ones `resolveVolumeOps` gives
 * an operation. The node caps this number per job.
 */
export function countMountedVolumes(
  entries: ReadonlyArray<{ name: string; ops?: readonly VolumeOpTarget[] }>,
  definition?: JobDefinition
): number {
  const referenced = collectReferencedOpVolumeNames(definition);
  return entries.filter(
    ({ name, ops }) => referenced.has(name) || resolveVolumeOps(name, ops, definition).length > 0
  ).length;
}
