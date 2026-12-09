import type { Db } from "mongodb";

import { handleExtensionRejected } from "./handleExtensionRejected.js";

import type { OutstandingTasksDocument } from "../../../../types/index.js";

/** `handleExtensionRejected` for the job an EXTEND task was extending. */
export async function handleTaskExtensionRejected(db: Db, task: OutstandingTasksDocument): Promise<void> {
  if (!task.job) return;
  await handleExtensionRejected(db, task.deployment, task.job);
}
