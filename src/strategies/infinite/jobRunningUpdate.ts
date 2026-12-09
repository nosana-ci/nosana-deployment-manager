import { findDeployment } from "../utils/shared.js";
import { scheduleTask } from "../../tasks/scheduleTask.js";
import { NosanaCollections } from "../../definitions/collection.js";

import { OnEvent, type StrategyListener } from "../../client/listener/types.js";
import { armStartupDeadline } from "./utils/armStartupDeadline.js";
import { isActiveInfiniteDeployment } from "./utils/isActiveInfiniteDeployment.js";
import { computeRotationDueAt } from "../../tasks/utils/timeoutBounds.js";

import { type JobsDocument, JobsDocumentFields, JobState, TaskType } from "../../types/index.js";

/**
 * A job of an INFINITE deployment started RUNNING on a node:
 *   - its startup deadline is armed;
 *   - if it took the deployment over `replicas` (it replaces a job being
 *     rotated out), one job is stopped, once however often the job is written
 *     RUNNING while that stop is pending. Every active job counts, whatever
 *     revision it runs: a revision change updates them in place;
 *   - when `deployment.timeout` is set, its rotation is scheduled: a LIST,
 *     `rotation_time` before the job times out (counted from when it started),
 *     keyed on the job so a job written RUNNING twice queues it once. It is the
 *     job's replacement to be: listed ahead of the end when a node is spare, or
 *     as soon as the job ends (see `infiniteJobStateCompletedOrStopUpdate`).
 *     Without a timeout the job extends indefinitely (via
 *     `jobRunningExtendUpdate`) and is replaced when it ends, or at once
 *     when its node rejects an extension.
 */
export const infiniteJobRunningUpdate: StrategyListener<JobsDocument> = [
  OnEvent.UPDATE,
  async ({ deployment: jobDeployment, job, time_start }, db) => {
    const deployment = await findDeployment(db, jobDeployment);
    if (!deployment || !isActiveInfiniteDeployment(deployment)) return;

    // A node has taken the job: start its startup-timeout clock (no-op unless the
    // deployment configured one).
    await armStartupDeadline(db, deployment, job);

    const runningJobsCount = await db
      .collection<JobsDocument>(NosanaCollections.JOBS)
      .countDocuments({
        deployment: jobDeployment,
        state: {
          $in: [JobState.QUEUED, JobState.RUNNING],
        },
      });

    if (runningJobsCount > deployment.replicas) {
      await scheduleTask(
        db,
        TaskType.STOP,
        deployment.id,
        deployment.status,
        new Date(),
        {
          limit: 1,
          reason: "overcount",
          idempotent: true,
        },
      );
    }

    if (deployment.timeout !== undefined) {
      await scheduleTask(
        db,
        TaskType.LIST,
        deployment.id,
        deployment.status,
        computeRotationDueAt(time_start, deployment.timeout, deployment.rotation_time),
        {
          job,
          limit: 1,
          idempotent: true,
        }
      );
    }
  },
  {
    fields: [JobsDocumentFields.STATE],
    filters: { state: { $eq: JobState.RUNNING } },
  }
];

