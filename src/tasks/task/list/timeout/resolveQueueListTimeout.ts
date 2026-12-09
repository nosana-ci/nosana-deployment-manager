import { getMarketJobTimeout } from "../../../../kit/marketTimeout.js";
import { messageOf } from "../../../idempotency/errorInfo.js";
import { onListError } from "../events/index.js";
import { fitListTimeout } from "./fitListTimeout.js";
import { reportUnfitListTimeout } from "./reportUnfitListTimeout.js";

import type { RetrySignal } from "../../retry/index.js";
import type { EventsCollection, OutstandingTasksDocument, TasksCollection } from "../../../../types/index.js";

/**
 * The timeout a market-queue LIST posts, frozen on the task. A self-custody
 * LIST signs a new transaction each attempt, so it re-clamps a frozen timeout
 * its market has since been lowered below. An API-key LIST re-sends its first
 * payload, so a frozen timeout stays and an unfit one is reported. Null (with
 * the error recorded) when the market's timeout cannot be read.
 */
export async function resolveQueueListTimeout(args: {
  tasks: TasksCollection;
  events: EventsCollection;
  task: OutstandingTasksDocument;
  apiKey: boolean;
  setRetrySignal: (sig: RetrySignal) => void;
}): Promise<number | null> {
  const { tasks, events, task, apiKey, setRetrySignal } = args;
  const market = task.deployment.market!;
  const frozen = task.timeout_seconds;
  if (apiKey && frozen != null) {
    await reportUnfitListTimeout(events, task, [{ timeout: frozen, market }]);
    return frozen;
  }

  let marketTimeout: number;
  try {
    marketTimeout = await getMarketJobTimeout(market);
  } catch (error) {
    onListError(events, task, `Failed to resolve market timeout: ${messageOf(error)}`, setRetrySignal);
    return null;
  }

  const timeout = fitListTimeout(frozen, task.deployment.timeout, marketTimeout);
  if (timeout !== frozen) {
    task.timeout_seconds = timeout;
    await tasks.updateOne({ _id: task._id }, { $set: { timeout_seconds: timeout } });
  }
  return timeout;
}
