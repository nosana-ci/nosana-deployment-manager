import { JobsRepository, TasksRepository } from "../../../repositories/index.js";

import { type DeploymentDocument, JobState, TaskType } from "../../../types/index.js";

/**
 * Whether the job is already being replaced: a LIST for it is running or
 * handing off a shortfall, or its replacement is up and an overcount STOP is
 * due to retire one of them. Finished tasks are deleted, so the job count is
 * the only trace of a rotation that has already listed.
 */
export async function isRotationUnderway(
  deployment: Pick<DeploymentDocument, "id" | "replicas">,
  job: string
): Promise<boolean> {
  const rotation = await TasksRepository.findOne({ deploymentId: deployment.id, task: TaskType.LIST, job });
  if (rotation) return true;

  const activeJobs = await JobsRepository.count({
    deployment: deployment.id,
    state: { $in: [JobState.QUEUED, JobState.RUNNING] },
  });
  return activeJobs > deployment.replicas;
}
