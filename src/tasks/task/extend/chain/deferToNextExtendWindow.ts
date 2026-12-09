import type { Db } from "mongodb";

import { scheduleTask } from "../../../scheduleTask.js";
import { handleTaskExtensionRejected } from "../rejection/handleTaskExtensionRejected.js";
import { deferredDueAt } from "./deferredDueAt.js";
import { readExtendPlan } from "./readExtendPlan.js";

import { TaskType, type OutstandingTasksDocument } from "../../../../types/index.js";

/** Re-plan an EXTEND that fired before the program allowed any extension. */
export async function deferToNextExtendWindow(db: Db, task: OutstandingTasksDocument, job: string): Promise<void> {
  const { plan } = await readExtendPlan(task.deployment, job);
  if (plan.kind === "rejected") await handleTaskExtensionRejected(db, task);
  if (plan.kind !== "due") return;

  await scheduleTask(db, TaskType.EXTEND, task.deploymentId, task.deployment.status, deferredDueAt(plan.at), {
    job,
    idempotent: true,
  });
}
