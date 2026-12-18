import type { ContainerRun, JobDefinition } from "@nosana/kit";

import type { VolumeOpTarget } from "../types/index.js";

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
 * Where each operation of `definition` sees a deployment volume: exactly the
 * `ops` it was attached with that name an operation of `definition`. A volume
 * attached without `ops`, such as one a revision declares, is mounted only
 * where the definition's own `op.args.volumes` mount it.
 */
export function resolveVolumeOps(
  ops: readonly VolumeOpTarget[] | undefined,
  definition?: JobDefinition
): ResolvedOpMountTarget[] {
  const containerOpIds = collectContainerOpIds(definition);
  return (ops ?? [])
    .filter((entry) => !definition || containerOpIds.has(entry.id))
    .map((entry) => ({ id: entry.id, target: entry.target, readonly: entry.readonly === true }));
}

/**
 * Where a running job's operations see the deployment volume `name`: where
 * the job definition's own `op.args.volumes` mount it, then its `ops`. A
 * remount after the volume changes has to reach both.
 */
export function resolveRunningJobVolumeOps(
  name: string,
  ops: readonly VolumeOpTarget[] | undefined,
  definition?: JobDefinition
): ResolvedOpMountTarget[] {
  return [...resolveDefinitionMounts(name, definition), ...resolveVolumeOps(ops, definition)];
}

function resolveDefinitionMounts(name: string, definition?: JobDefinition): ResolvedOpMountTarget[] {
  return (definition?.ops ?? []).flatMap((op) => {
    if (op.type !== "container/run") return [];
    const mount = (op.args as ContainerRun).volumes?.find((volume) => volume.name === name);
    return mount ? [{ id: op.id, target: mount.dest, readonly: mount.readonly === true }] : [];
  });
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
    ({ name, ops }) => referenced.has(name) || resolveVolumeOps(ops, definition).length > 0
  ).length;
}
