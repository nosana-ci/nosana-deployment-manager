import {
  MAX_VOLUMES_PER_JOB,
  volumeTargetsOverlap,
  type ContainerRun,
  type JobDefinition,
  type Volume,
} from "@nosana/kit";

import { ErrorMessages } from "../errors/index.js";
import { isS3VolumeDefinition, resolveDeploymentMountsByOp } from "./jobDefinition.js";
import { countMountedVolumes } from "./resolveOps.js";
import type { VolumeOpTarget } from "../types/index.js";

type VolumePlacement = { name: string; ops?: readonly VolumeOpTarget[] };

/**
 * Explains why a job running `jobDefinition` cannot mount the deployment's
 * volumes `entries`, or returns null: a deployment volume named like a
 * volume of another type the definition declares (serving it would replace
 * that volume wherever the definition mounts it), more volumes than the node
 * takes per job, or a deployment volume whose target is on, over or under
 * another volume of the same operation, the definition's own or the
 * deployment's. The node refuses such a mount into a running container, and
 * one mount would hide the other.
 */
export function deploymentVolumeMountsProblem(
  jobDefinition: JobDefinition,
  entries: readonly VolumePlacement[]
): string | null {
  const clash = entries.find(({ name }) => declaresOtherVolumeType(jobDefinition, name));
  if (clash) {
    return `Volume "${clash.name}" is already declared in the job definition as a volume of another type.`;
  }
  if (countMountedVolumes(entries, jobDefinition) > MAX_VOLUMES_PER_JOB) {
    return ErrorMessages.deployments.VOLUME_LIMIT_REACHED;
  }
  return overlapProblem(jobDefinition, entries);
}

function declaresOtherVolumeType(jobDefinition: JobDefinition, name: string): boolean {
  const declared = jobDefinition.volumes?.[name];
  return declared !== undefined && !isS3VolumeDefinition(declared);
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
  const twice = added.find(({ name }) => own.some((volume) => volume.name === name));
  if (twice) return `Operation "${opId}" already mounts volume "${twice.name}" in its job definition.`;
  for (const [index, mount] of added.entries()) {
    const other = [...own, ...added.slice(index + 1)].find(({ dest }) => volumeTargetsOverlap(mount.dest, dest));
    if (other) {
      return `Volume "${mount.name}" at "${mount.dest}" overlaps volume "${other.name}" at "${other.dest}" in operation "${opId}".`;
    }
  }
  return null;
}
