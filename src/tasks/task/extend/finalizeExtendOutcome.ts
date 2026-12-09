import type { Db } from "mongodb";

import { handleTaskExtensionRejected } from "./rejection/handleTaskExtensionRejected.js";
import { handleTerminalExtendError } from "./handleTerminalExtendError.js";
import {
  type RetrySignal,
  applyRetryState,
  archiveBannedOwner,
  clearRetryState,
  retryDelayMs,
  shouldRetry,
} from "../retry/index.js";

import type { DeploymentCollection, OutstandingTasksDocument, TaskRunResult } from "../../../types/index.js";
import type { ExtendStopReason } from "./prepareExtendWorker.js";

/** Turn a finished EXTEND run into the task's outcome, applying its side effects. */
export async function finalizeExtendOutcome(args: {
  db: Db;
  task: OutstandingTasksDocument;
  deployments: DeploymentCollection;
  result: { aborted: boolean; confirmed: number; retry: boolean; retryAfterMs?: number };
  stopReason: ExtendStopReason | undefined;
  lastError: string | undefined;
  retrySignal: RetrySignal | undefined;
}): Promise<TaskRunResult> {
  const { db, task, deployments, result, stopReason, lastError, retrySignal } = args;

  if (stopReason === "rejected") {
    await handleTaskExtensionRejected(db, task);
    return { outcome: "COMPLETED", successCount: result.confirmed };
  }
  if (stopReason) return { outcome: "COMPLETED", successCount: result.confirmed };

  // Before the terminal errors: a clawed-back owner is banned whatever else
  // the failed extend's job reports.
  if (retrySignal?.negativeBalance) {
    await archiveBannedOwner(db, task.deployment.owner);
    return { outcome: "FAILED", successCount: result.confirmed };
  }

  if (await handleTerminalExtendError(db, task, lastError)) {
    return { outcome: "COMPLETED", successCount: result.confirmed };
  }

  if (shouldRetry(result, retrySignal)) {
    const delayMs = retryDelayMs(task, result, retrySignal);
    await applyRetryState(deployments, task.deploymentId, retrySignal, delayMs);
    return { outcome: "RETRY", successCount: result.confirmed, retryAfterMs: delayMs };
  }

  if ((task.inflight_retries ?? 0) > 0) await clearRetryState(deployments, task.deploymentId);
  return { outcome: "COMPLETED", successCount: result.confirmed };
}
