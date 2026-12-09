import type { Db } from "mongodb";

import { deferToNextExtendWindow } from "./chain/deferToNextExtendWindow.js";
import { isTimeoutNotGreaterError } from "./isTimeoutNotGreaterError.js";

import type { OutstandingTasksDocument } from "../../../types/index.js";

/**
 * Handle the extend errors that must NOT enter the retry ladder, and say
 * whether `lastError` was one:
 *   - `JobTimeoutNotGreater` -> fired too early, defer to the next extend window.
 */
export async function handleTerminalExtendError(
  db: Db,
  task: OutstandingTasksDocument,
  lastError: string | undefined
): Promise<boolean> {
  if (!lastError) return false;

  if (isTimeoutNotGreaterError(lastError) && task.job) {
    await deferToNextExtendWindow(db, task, task.job);
    return true;
  }

  return false;
}
