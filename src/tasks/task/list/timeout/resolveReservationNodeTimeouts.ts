import { messageOf } from "../../../idempotency/errorInfo.js";
import { onListError } from "../events/index.js";
import { attachClampedNodeTimeouts } from "../reserve.js";
import { reportUnfitListTimeout } from "./reportUnfitListTimeout.js";

import type { RetrySignal } from "../../retry/index.js";
import type { EventsCollection, OutstandingTasksDocument, TasksCollection } from "../../../../types/index.js";

/**
 * Give a reservation's nodes the timeouts they are assigned with: on a
 * webhook-delivered or pre-deploy reservation, and again on each self-custody
 * attempt, which re-clamps a timeout its market has since been lowered below.
 * An API-key assign re-sends its first payload, so once every node has a
 * timeout they stay and an unfit one is reported. False (with the error
 * recorded) when a market's timeout cannot be read.
 */
export async function resolveReservationNodeTimeouts(args: {
  tasks: TasksCollection;
  events: EventsCollection;
  task: OutstandingTasksDocument;
  reservation: NonNullable<OutstandingTasksDocument["reservation"]>;
  persist: boolean;
  apiKey: boolean;
  setRetrySignal: (sig: RetrySignal) => void;
}): Promise<boolean> {
  const { tasks, events, task, reservation, persist, apiKey, setRetrySignal } = args;
  if (apiKey && reservation.nodes.every((node) => node.timeout != null)) {
    await reportUnfitListTimeout(
      events,
      task,
      reservation.nodes.map(({ timeout, market }) => ({ timeout: timeout!, market }))
    );
    return true;
  }

  try {
    const changed = await attachClampedNodeTimeouts(reservation.nodes, task.deployment.timeout);
    if (changed && persist) await tasks.updateOne({ _id: task._id }, { $set: { reservation } });
    return true;
  } catch (error) {
    onListError(events, task, `Failed to resolve market timeout: ${messageOf(error)}`, setRetrySignal);
    return false;
  }
}
