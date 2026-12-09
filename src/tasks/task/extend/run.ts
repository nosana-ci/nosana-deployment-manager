import type { Db } from "mongodb";

import { getRepository } from "../../../repositories/index.js";
import { reconcileUnits, OrchestrateHandlers } from "../../execution/orchestrate/index.js";
import { onExtendConfirmed, onExtendError } from "./events/index.js";
import { prepareExtendWorker, type ExtendStopReason } from "./prepareExtendWorker.js";
import { finalizeExtendOutcome } from "./finalizeExtendOutcome.js";

import type { RetrySignal } from "../retry/index.js";
import type { OutstandingTasksDocument, TaskRunResult } from "../../../types/index.js";

export async function runExtendTask(
  db: Db,
  task: OutstandingTasksDocument,
  signal: AbortSignal
): Promise<TaskRunResult> {
  const tasks = getRepository("tasks").collection;
  const events = getRepository("events").collection;
  const deployments = getRepository("deployments").collection;

  let retrySignal: RetrySignal | undefined;
  let lastError: string | undefined;
  let stopReason: ExtendStopReason | undefined;
  const setRetrySignal = (sig: RetrySignal) => {
    retrySignal = sig;
  };
  const handlers: OrchestrateHandlers = {
    onConfirmed: (_unit, signature, job) =>
      job ? onExtendConfirmed(events, task, db, signature, job) : undefined,
    onError: (_unit, error, signature) => {
      lastError = error;
      onExtendError(error, events, task, setRetrySignal, signature);
    },
  };

  const result = await reconcileUnits({
    tasks,
    taskId: task._id,
    existing: task.transactions ?? [],
    target: 1,
    signal,
    handlers,
    makeWorker: (count, startUnit) =>
      prepareExtendWorker({
        db,
        task,
        tasks,
        events,
        count,
        startUnit,
        setRetrySignal,
        setStopReason: (reason) => {
          stopReason = reason;
        },
      }),
  });

  if (result.aborted) return { outcome: "ABORTED", successCount: result.confirmed };
  return finalizeExtendOutcome({ db, task, deployments, result, stopReason, lastError, retrySignal });
}
