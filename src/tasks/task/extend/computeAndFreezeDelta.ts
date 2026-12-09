import { getMarketJobTimeout } from "../../../kit/marketTimeout.js";
import { computeExtendDeltaSeconds, computeExtendDueAt } from "../../utils/timeoutBounds.js";
import { messageOf } from "../../idempotency/errorInfo.js";
import { deferredDueAt } from "./chain/deferredDueAt.js";

import type { OnchainJob } from "../../../kit/index.js";
import type { OutstandingTasksDocument, TasksCollection } from "../../../types/index.js";

/** How much a job's EXTEND should add, once the job is known to need one. */
export type ExtendDelta =
  | { kind: "extend"; seconds: number }
  | { kind: "done" }
  | { kind: "defer"; dueAt: Date }
  | { kind: "error"; message: string };

/**
 * Compute the clamped extend delta against the job's market `jobTimeout`, and
 * freeze it on the task: a reclaim must sign the same amount, or an API-key
 * retry would change the payload under its idempotency key.
 */
export async function computeAndFreezeDelta(
  task: OutstandingTasksDocument,
  tasks: TasksCollection,
  onchain: OnchainJob
): Promise<ExtendDelta> {
  let marketTimeoutSeconds: number;
  try {
    marketTimeoutSeconds = await getMarketJobTimeout(String(onchain.market));
  } catch (error) {
    return { kind: "error", message: `Failed to resolve market timeout: ${messageOf(error)}` };
  }

  const bounds = {
    deployment: task.deployment,
    timeStartSeconds: Number(onchain.timeStart),
    currentJobTimeoutSeconds: Number(onchain.timeout),
    marketTimeoutSeconds,
  };
  const decision = computeExtendDeltaSeconds(bounds);

  if (decision.kind === "already_met") return { kind: "done" };
  if (decision.kind === "too_early") return { kind: "defer", dueAt: deferredDueAt(computeExtendDueAt(bounds)) };

  await tasks.updateOne({ _id: task._id }, { $set: { resolved_extend_seconds: decision.seconds } });
  return { kind: "extend", seconds: decision.seconds };
}
