import { getMarketJobTimeout } from "../../../../kit/marketTimeout.js";
import { messageOf } from "../../../idempotency/errorInfo.js";

import type { EventsCollection, OutstandingTasksDocument } from "../../../../types/index.js";

/**
 * Say, once on the deployment, when an API-key LIST holds a timeout its market
 * no longer allows. Such a LIST re-sends its first payload under the same
 * idempotency key, so the deployment manager cannot re-clamp it: the program
 * refuses it until the market allows that timeout again, and the
 * client-manager reports nothing but a retry.
 */
export async function reportUnfitListTimeout(
  events: EventsCollection,
  task: OutstandingTasksDocument,
  listings: { timeout: number; market: string }[]
): Promise<void> {
  const unfit: string[] = [];
  for (const { timeout, market } of listings) {
    let marketTimeout: number;
    try {
      marketTimeout = await getMarketJobTimeout(market);
    } catch (error) {
      console.warn(`[list] could not read market ${market} to check a frozen LIST timeout: ${messageOf(error)}`);
      continue;
    }
    if (timeout > marketTimeout) {
      unfit.push(`${timeout}s exceeds the jobTimeout of ${marketTimeout}s in market ${market}`);
    }
  }
  if (unfit.length === 0) return;

  const message =
    `The LIST timeout of ${[...new Set(unfit)].join("; ")}. ` +
    "This API-key LIST must re-send its first request, so it cannot land until the market allows that timeout again.";
  // Every retry re-checks: record each distinct report once.
  await events.updateOne(
    { deploymentId: task.deploymentId, type: "JOB_LIST_ERROR", message },
    { $setOnInsert: { deploymentId: task.deploymentId, category: "Deployment", type: "JOB_LIST_ERROR", message, created_at: new Date() } },
    { upsert: true }
  );
}
