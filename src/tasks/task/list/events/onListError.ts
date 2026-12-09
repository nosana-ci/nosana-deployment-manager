import {
  EventsCollection,
  OutstandingTasksDocument,
} from "../../../../types/index.js";
import { forgetMarketJobTimeout } from "../../../../kit/marketTimeout.js";
import { classifyTaskError, RetrySignal } from "../../retry/index.js";
import { isJobTimeoutTooLargeError } from "../timeout/isJobTimeoutTooLargeError.js";

export function onListError(
  events: EventsCollection,
  task: OutstandingTasksDocument,
  error: string,
  setRetrySignal: (signal: RetrySignal) => void,
  tx?: string
) {
  events.insertOne({
    deploymentId: task.deploymentId,
    category: "Deployment",
    type: "JOB_LIST_ERROR",
    message: error,
    tx,
    created_at: new Date(),
  });

  // The program refused a timeout the cached market value allowed: the market
  // was lowered, so the next attempt reads it from the chain and re-clamps.
  if (isJobTimeoutTooLargeError(error)) {
    const markets = [task.deployment.market, ...(task.reservation?.nodes ?? []).map((node) => node.market)];
    markets.forEach((market) => market && forgetMarketJobTimeout(market));
  }

  setRetrySignal(classifyTaskError(error));
}
