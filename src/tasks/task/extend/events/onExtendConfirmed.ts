import type { Db } from "mongodb";

import { scheduleTask } from "../../../scheduleTask.js";
import { handleTaskExtensionRejected } from "../rejection/handleTaskExtensionRejected.js";
import { readExtendPlan } from "../chain/readExtendPlan.js";

import { TaskType } from "../../../../types/index.js";
import type { EventsCollection, OutstandingTasksDocument } from "../../../../types/index.js";

export async function onExtendConfirmed(
  events: EventsCollection,
  task: OutstandingTasksDocument,
  db: Db,
  signature: string,
  job: string
) {
  // A tx-less confirmation is a terminal no-op: the job has already settled
  // (stopped/completed), so the CM extended nothing. End the cycle here — do NOT
  // reschedule — otherwise a dead job would no-op-and-reschedule forever.
  if (!signature) return;

  // Self-custody marks the unit CONFIRMED before calling this handler, so a
  // throw here would not re-run on reclaim: `readExtendPlan` never throws on a
  // failed chain read, it plans a short re-check instead.
  const { plan } = await readExtendPlan(task.deployment, job);

  // The node rejected further extensions while the job still needs them: rotate
  // now (INFINITE), since nothing else will once this chain ends.
  if (plan.kind === "rejected") await handleTaskExtensionRejected(db, task);

  if (plan.kind !== "due") {
    await logExtendSuccess(events, task.deploymentId, signature);
    return;
  }

  // Schedule the next cycle idempotently FIRST: if a crash hit after a prior
  // confirm but before this task was deleted, the reclaim re-runs this handler
  // against a CM replay — `idempotent` makes the re-schedule a no-op so we never
  // queue two extend cycles (a double-extend). Gate the success event on the same
  // signal so a replay doesn't double-log either.
  const scheduled = await scheduleTask(
    db,
    TaskType.EXTEND,
    task.deploymentId,
    task.deployment.status,
    plan.at,
    { job, idempotent: true }
  );

  if (!scheduled) return;

  await logExtendSuccess(events, task.deploymentId, signature);
}

async function logExtendSuccess(
  events: EventsCollection,
  deploymentId: string,
  signature: string
): Promise<void> {
  await events.insertOne({
    deploymentId,
    category: "Deployment",
    type: "JOB_EXTEND_SUCCESSFUL",
    message: `Successfully extended job - TX ${signature}`,
    tx: signature,
    created_at: new Date(),
  });
}
