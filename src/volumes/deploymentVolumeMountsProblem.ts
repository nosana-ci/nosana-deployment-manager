import { volumeTargetsOverlap, type ContainerRun, type JobDefinition, type Volume } from "@nosana/kit";

import { ErrorMessages } from "../errors/index.js";
import { resolveDeploymentMountsByOp } from "./jobDefinition.js";
import { countMountedVolumes, MAX_VOLUMES_PER_JOB } from "./resolveOps.js";
import type { VolumeOpTarget } from "../types/index.js";

type VolumePlacement = { name: string; ops?: readonly VolumeOpTarget[] };

/**
 * Explains why a job running `jobDefinition` cannot mount the deployment's
 * volumes `entries`, or returns null: more volumes than the node takes per
 * job, or a deployment volume whose target is on, over or under another
 * volume of the same operation, the definition's own or the deployment's. The
 * node refuses such a mount into a running container, and one mount would
 * hide the other.
 */
export function deploymentVolumeMountsProblem(
  jobDefinition: JobDefinition,
  entries: readonly VolumePlacement[]
): string | null {
  if (countMountedVolumes(entries, jobDefinition) > MAX_VOLUMES_PER_JOB) {
    return ErrorMessages.deployments.VOLUME_LIMIT_REACHED;
  }
  return overlapProblem(jobDefinition, entries);
}

function overlapProblem(jobDefinition: JobDefinition, entries: readonly VolumePlacement[]): string | null {
  const mountsByOp = resolveDeploymentMountsByOp(jobDefinition, entries);
  for (const op of jobDefinition.ops) {
    const added = mountsByOp.get(op.id);
    if (op.type !== "container/run" || !added) continue;
    const own = (op.args as ContainerRun).volumes ?? [];
    const problem = findOverlap(op.id, added, own);
    if (problem) return problem;
  }
  return null;
}

function findOverlap(opId: string, added: readonly Volume[], own: readonly Volume[]): string | null {
  for (const [index, mount] of added.entries()) {
    const other = [...own, ...added.slice(index + 1)].find(({ dest }) => volumeTargetsOverlap(mount.dest, dest));
    if (other) {
      return `Volume "${mount.name}" at "${mount.dest}" overlaps volume "${other.name}" at "${other.dest}" in operation "${opId}".`;
    }
  }
  return null;
}
