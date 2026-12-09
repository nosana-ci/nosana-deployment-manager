import { address } from "@nosana/kit";
import type { Db } from "mongodb";

import { getKit } from "../../../kit/index.js";
import { deferToNextExtendWindow } from "./chain/deferToNextExtendWindow.js";
import { isTimeoutNotGreaterError } from "./isTimeoutNotGreaterError.js";
import { isExtensionRejectedError } from "./rejection/handleExtensionRejected.js";
import { handleTaskExtensionRejected } from "./rejection/handleTaskExtensionRejected.js";

import type { OutstandingTasksDocument } from "../../../types/index.js";

/**
 * Handle the extend errors that must NOT enter the retry ladder, and say
 * whether `lastError` was one:
 *   - node rejected further extensions -> rotate immediately (INFINITE) & stop.
 *   - `JobTimeoutNotGreater` -> fired too early, defer to the next extend window.
 */
export async function handleTerminalExtendError(
  db: Db,
  task: OutstandingTasksDocument,
  lastError: string | undefined
): Promise<boolean> {
  if (!lastError) return false;

  // The error does not always name the rejection, so the chain is asked too.
  let rejected = isExtensionRejectedError(lastError);
  if (!rejected && task.job) {
    try {
      rejected = Boolean((await getKit().jobs.get(address(task.job), false)).extensionRejected);
    } catch {
      // An unreadable chain leaves the error to the retry ladder.
    }
  }
  if (rejected) {
    await handleTaskExtensionRejected(db, task);
    return true;
  }

  if (isTimeoutNotGreaterError(lastError) && task.job) {
    await deferToNextExtendWindow(db, task, task.job);
    return true;
  }

  return false;
}
