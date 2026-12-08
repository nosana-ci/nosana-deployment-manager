import { getRepository } from "../../../repositories/index.js";
import { LIST_IN_FLIGHT } from "../../queue/wanted/index.js";

import { TaskStatus, TaskType } from "../../../types/index.js";

/**
 * Let the deployment's waiting LISTs list a new active revision: clears the
 * revision and definition hash each one fixed, so it fixes them afresh on its
 * next attempt. Only a pending LIST that has sent nothing: one being run, or
 * one whose transactions or assignment are out, must re-post what it planned.
 * The job count stays, as it does not depend on the revision.
 */
export async function unfreezeListRevisions(deploymentId: string, activeRevision: number): Promise<void> {
  await getRepository("tasks").collection.updateMany(
    {
      deploymentId,
      task: TaskType.LIST,
      status: TaskStatus.PENDING,
      active_revision: { $exists: true, $ne: activeRevision },
      $nor: LIST_IN_FLIGHT,
    },
    { $unset: { active_revision: "", ipfs_definition_hash: "" } }
  );
}
