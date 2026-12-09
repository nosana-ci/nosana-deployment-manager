import { scheduleTask } from "../../tasks/scheduleTask.js";
import { unfreezeListRevisions } from "../../tasks/task/list/unfreezeListRevisions.js";

import { OnEvent, type StrategyListener } from "../../client/listener/types.js";
import { type DeploymentDocument, DeploymentDocumentFields, DeploymentStatus, TaskType } from "../../types/index.js";

/**
 * Moves a deployment to its new active revision without touching its schedule:
 *   - running jobs are updated in place by an UPDATE, keeping their node,
 *     timeout and EXTEND chain;
 *   - a public deployment's jobs no node has started are delisted and relisted
 *     on the new revision by a STOP, as their on-chain definition is the old
 *     one. A confidential job is served the new definition when it starts;
 *   - LISTs that have sent nothing list the new revision.
 * Both tasks are idempotent, so a duplicate change event queues nothing twice,
 * and neither checks the deployment's status: a task the deployment no longer
 * wants is dropped when it comes due.
 */
export const deploymentRevisionUpdate: StrategyListener<DeploymentDocument> = [
  OnEvent.UPDATE,
  async ({ id, active_revision, confidential, status }, db) => {
    await unfreezeListRevisions(id, active_revision);
    await scheduleTask(db, TaskType.UPDATE, id, status, new Date(), { reason: "revision", idempotent: true });
    if (confidential) return;
    await scheduleTask(db, TaskType.STOP, id, status, new Date(), { active_revision, reason: "revision", idempotent: true });
  },
  {
    fields: [DeploymentDocumentFields.ACTIVE_REVISION],
    filters: {
      status: { $ne: DeploymentStatus.DRAFT },
    }
  }
];
