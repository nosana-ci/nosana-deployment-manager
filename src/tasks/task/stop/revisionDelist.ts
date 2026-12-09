import type { Db } from "mongodb";

import { getRepository } from "../../../repositories/index.js";
import { scheduleTask } from "../../scheduleTask.js";
import { isDelistedOnRevisionChange, type RevisionChange } from "../../utils/isDelistedOnRevisionChange.js";
import { selectJobsToStop } from "./selectJobsToStop.js";

import { ACTIVE_JOB_STATES, TaskType } from "../../../types/index.js";
import type { OutstandingTasksDocument } from "../../../types/index.js";

/** The revision change a STOP delists for: one carrying a revision is a change's delist. */
export function revisionChangeOf(task: OutstandingTasksDocument): RevisionChange | undefined {
  if (!task.active_revision) return undefined;
  return { confidential: task.deployment.confidential, active_revision: task.active_revision };
}

/**
 * Fix a revision change's delist on its first attempt, and list the
 * replacements before anything is stopped: one LIST handed off from this STOP,
 * for exactly the jobs it delists, in the revision active when it runs.
 * Scheduled first, so a deployment whose last job is delisted is never taken
 * for finished (see `jobAllActiveJobsStop`), and once (`handoff_of`) however
 * often this STOP is reclaimed. A job an earlier change's STOP already delists
 * is left to it, so no job is relisted twice.
 * @returns the jobs to stop.
 */
export async function planRevisionDelist(
  db: Db,
  task: OutstandingTasksDocument,
  revisionChange: RevisionChange
): Promise<string[]> {
  const taken = await delistedByOtherChanges(task);
  const targets = selectJobsToStop(
    task.jobs.filter(({ job }) => !taken.has(job)),
    { revisionChange }
  ).map(({ job }) => job);

  if (targets.length > 0) {
    await scheduleTask(db, TaskType.LIST, task.deploymentId, task.deployment.status, new Date(), {
      limit: targets.length,
      reason: "revision",
      handoff_of: task._id,
    });
  }
  return targets;
}

/**
 * The jobs a revision change still has to delist that no STOP has taken: ones
 * a LIST in flight landed after this STOP fixed its targets.
 */
export async function countRevisionStragglers(
  task: OutstandingTasksDocument,
  revisionChange: RevisionChange,
  stopTargets: string[]
): Promise<number> {
  const [active, taken] = await Promise.all([
    getRepository("jobs").collection
      .find(
        { deployment: task.deploymentId, state: { $in: [...ACTIVE_JOB_STATES] }, job: { $nin: stopTargets } },
        { projection: { job: 1, revision: 1, time_start: 1 } }
      )
      .toArray(),
    delistedByOtherChanges(task),
  ]);
  return active.filter((job) => !taken.has(job.job) && isDelistedOnRevisionChange(job, revisionChange)).length;
}

/** The jobs the deployment's other revision-change STOPs have fixed as theirs to delist. */
async function delistedByOtherChanges(task: OutstandingTasksDocument): Promise<Set<string>> {
  const others = await getRepository("tasks").collection
    .find(
      {
        deploymentId: task.deploymentId,
        task: TaskType.STOP,
        reason: "revision",
        _id: { $ne: task._id },
        stop_targets: { $exists: true },
      },
      { projection: { stop_targets: 1 } }
    )
    .toArray();
  return new Set(others.flatMap(({ stop_targets }) => stop_targets ?? []));
}
