import { address } from "@nosana/kit";

import { getKit, type OnchainJob } from "../../../kit/index.js";
import { messageOf } from "../../idempotency/errorInfo.js";
import { classifyJobForExtend } from "./chain/classifyJobForExtend.js";
import { deferredDueAt } from "./chain/deferredDueAt.js";
import { computeAndFreezeDelta, type ExtendDelta } from "./computeAndFreezeDelta.js";

import type { OutstandingTasksDocument, TasksCollection } from "../../../types/index.js";

/** What an EXTEND task should do with its job: an extend delta, or a reason not to sign one. */
export type ResolvedExtend = ExtendDelta | { kind: "rejected" };

/**
 * Resolve the extend delta (in seconds) for the task's job against its current
 * on-chain state, reusing the delta a prior attempt froze.
 */
export async function resolveExtendSeconds(
  task: OutstandingTasksDocument,
  tasks: TasksCollection
): Promise<ResolvedExtend> {
  if (!task.job) return { kind: "error", message: "No job specified for extension." };

  let onchain: OnchainJob;
  try {
    onchain = await getKit().jobs.get(address(task.job));
  } catch (error) {
    return { kind: "error", message: `Failed to read job ${task.job} on-chain: ${messageOf(error)}` };
  }

  // Checked even when a prior attempt froze a delta (e.g. the deployment
  // timeout was decreased while the task was retrying).
  const state = classifyJobForExtend(task.deployment, onchain);
  if (state === "settled" || state === "target_met") return { kind: "done" };
  if (state === "rejected") return { kind: "rejected" };
  // Only running jobs have a RunAccount and can be extended on-chain.
  if (state === "queued") return { kind: "defer", dueAt: deferredDueAt(new Date()) };

  // Reuse the frozen delta on reclaims so API-key retries keep the same payload hash.
  if (task.resolved_extend_seconds != null) {
    return { kind: "extend", seconds: task.resolved_extend_seconds };
  }

  return computeAndFreezeDelta(task, tasks, onchain);
}
