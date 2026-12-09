import type { Db } from "mongodb";

import { VaultWorker } from "../../../worker/Worker.js";
import { checkTaskWanted } from "../../queue/wanted/index.js";
import { scheduleTask } from "../../scheduleTask.js";
import { onExtendError } from "./events/index.js";
import { resolveExtendSeconds } from "./resolveExtendSeconds.js";

import {
  type EventsCollection,
  type OutstandingTasksDocument,
  type TasksCollection,
  TaskType,
  type WorkerData,
} from "../../../types/index.js";
import type { RetrySignal } from "../retry/index.js";

/** Why an EXTEND task ended without signing anything. */
export type ExtendStopReason = "unwanted" | "done" | "rejected" | "deferred";

/**
 * The worker that signs this task's EXTEND, or null when nothing is to be
 * signed: the reason is passed to `setStopReason`, or an error to the task's
 * retry signal.
 */
export async function prepareExtendWorker(args: {
  db: Db;
  task: OutstandingTasksDocument;
  tasks: TasksCollection;
  events: EventsCollection;
  count: number;
  startUnit: number;
  setRetrySignal: (sig: RetrySignal) => void;
  setStopReason: (reason: ExtendStopReason) => void;
}): Promise<VaultWorker<WorkerData> | null> {
  const { db, task, tasks, events, count, startUnit, setRetrySignal, setStopReason } = args;
  if (!(await checkTaskWanted(task))) {
    setStopReason("unwanted");
    return null;
  }

  const resolved = await resolveExtendSeconds(task, tasks);
  if (resolved.kind === "done" || resolved.kind === "rejected") {
    setStopReason(resolved.kind);
    return null;
  }
  if (resolved.kind === "defer") {
    await scheduleTask(db, TaskType.EXTEND, task.deploymentId, task.deployment.status, resolved.dueAt, {
      job: task.job!,
      idempotent: true,
    });
    setStopReason("deferred");
    return null;
  }
  if (resolved.kind === "error") {
    onExtendError(resolved.message, events, task, setRetrySignal);
    return null;
  }

  return new VaultWorker<WorkerData>("../tasks/task/extend/worker.js", {
    workerData: {
      task,
      taskId: task._id.toHexString(),
      vault: task.deployment.vault.vault_key,
      timeoutSeconds: resolved.seconds,
      count,
      startUnit,
    },
  });
}
