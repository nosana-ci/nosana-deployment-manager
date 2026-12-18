import { NosanaCollections } from "../../definitions/collection.js";
import { scheduleTask } from "../../tasks/scheduleTask.js";
import { RUNNING_STATUSES } from "../../tasks/queue/wanted/index.js";
import { findDeployment } from "../utils/shared.js";

import { OnEvent, type StrategyListener } from "../../client/listener/types.js";
import {
  type DeploymentVolumeDocument,
  type JobsDocument,
  JobsDocumentFields,
  JobState,
  TaskType,
} from "../../types/index.js";

/**
 * Persists deployment volumes across job rotations, scale-ups, and restarts:
 * when a job transitions to RUNNING on a deployment with attached volumes,
 * schedules an idempotent SYNC_VOLUMES task for that job.
 */
export const jobRunningVolumesSync: StrategyListener<JobsDocument> = [
  OnEvent.UPDATE,
  async ({ deployment: jobDeployment, job }, db) => {
    const deployment = await findDeployment(db, jobDeployment);
    if (!deployment || !RUNNING_STATUSES.includes(deployment.status)) return;

    const volumeCount = await db
      .collection<DeploymentVolumeDocument>(NosanaCollections.DEPLOYMENT_VOLUMES)
      .countDocuments({ deployment: jobDeployment });
    if (volumeCount === 0) return;

    await scheduleTask(db, TaskType.SYNC_VOLUMES, deployment.id, deployment.status, new Date(), {
      job,
      idempotent: true,
    });
  },
  {
    fields: [JobsDocumentFields.STATE],
    filters: { state: { $eq: JobState.RUNNING } },
  },
];
