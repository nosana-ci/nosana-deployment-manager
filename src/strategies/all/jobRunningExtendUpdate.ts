import { scheduleTask } from "../../tasks/scheduleTask.js";
import { RUNNING_STATUSES } from "../../tasks/queue/wanted/index.js";
import { readExtendPlan } from "../../tasks/task/extend/chain/readExtendPlan.js";
import { findDeployment } from "../utils/shared.js";

import { OnEvent, type StrategyListener } from "../../client/listener/types.js";
import {
  JobsDocument,
  JobsDocumentFields,
  JobState,
  TaskType,
} from "../../types/index.js";

/**
 * Starts a RUNNING job's EXTEND chain, across all strategies:
 *   - `timeout` omitted (INFINITE / SIMPLE-EXTEND): always schedule EXTEND.
 *   - SIMPLE-EXTEND with `timeout`: always schedule EXTEND in bounded chunks.
 *   - SIMPLE / SCHEDULED / INFINITE with `timeout > market.jobTimeout`:
 *     schedule EXTEND until the job's on-chain timeout meets `deployment.timeout`.
 *   - SIMPLE / SCHEDULED / INFINITE with `timeout <= market.jobTimeout`: no-op.
 *
 * Idempotent per (deployment, job) because a job's STATE can be written to
 * RUNNING more than once (monitor updates + LIST-confirm reconcile).
 */
export const jobRunningExtendUpdate: StrategyListener<JobsDocument> = [
  OnEvent.UPDATE,
  async ({ deployment: jobDeployment, job }, db) => {
    const deployment = await findDeployment(db, jobDeployment);
    if (!deployment || !RUNNING_STATUSES.includes(deployment.status)) return;

    const { plan } = await readExtendPlan(deployment, job);
    if (plan.kind === "stop") return;

    await scheduleTask(db, TaskType.EXTEND, deployment.id, deployment.status, plan.at, {
      job,
      idempotent: true,
    });
  },
  {
    fields: [JobsDocumentFields.STATE],
    filters: { state: { $eq: JobState.RUNNING } },
  },
];
