import { scheduleTask } from "../../tasks/scheduleTask.js";
import { RUNNING_STATUSES } from "../../tasks/queue/wanted/index.js";
import { findDeployment } from "../utils/shared.js";

import { OnEvent, type StrategyListener } from "../../client/listener/types.js";
import { JobsDocument, JobsDocumentFields, JobState, TaskType } from "../../types/index.js";

/**
 * Updates a job that starts running on a revision that is no longer active:
 * one a LIST in flight posted before the change, which the change's UPDATE
 * could not reach while it was queued. Shares the change's idempotent UPDATE.
 */
export const jobRunningOutdatedRevisionUpdate: StrategyListener<JobsDocument> = [
  OnEvent.UPDATE,
  async ({ deployment: jobDeployment, revision }, db) => {
    const deployment = await findDeployment(db, jobDeployment);
    if (!deployment || !RUNNING_STATUSES.includes(deployment.status)) return;
    if (revision === deployment.active_revision) return;

    await scheduleTask(db, TaskType.UPDATE, deployment.id, deployment.status, new Date(), {
      reason: "revision",
      idempotent: true,
    });
  },
  {
    fields: [JobsDocumentFields.STATE],
    filters: { state: { $eq: JobState.RUNNING } },
  },
];
