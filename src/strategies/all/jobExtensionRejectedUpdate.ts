import { findDeployment } from "../utils/shared.js";
import { handleExtensionRejected } from "../../tasks/task/extend/rejection/handleExtensionRejected.js";
import { needsRejectionHandling } from "../../tasks/task/extend/rejection/needsRejectionHandling.js";

import { OnEvent, type StrategyListener } from "../../client/listener/types.js";
import {
  type JobsDocument,
  JobsDocumentFields,
  JobState,
} from "../../types/index.js";

/**
 * Proactive handler when a node calls `reject_extension` on-chain and the
 * account monitor records `extension_rejected: true` on the RUNNING job:
 * cancels pending EXTEND tasks immediately and, for active INFINITE
 * deployments, starts rotating the job right away instead of waiting for the
 * scheduled EXTEND task to fail.
 *
 * Skips jobs whose on-chain timeout already covers the deployment's timeout, so
 * a node disabling extensions cannot prematurely rotate a job already paid for
 * its full lifetime.
 */
export const jobExtensionRejectedUpdate: StrategyListener<JobsDocument> = [
  OnEvent.UPDATE,
  async ({ deployment: jobDeployment, job }, db) => {
    const deployment = await findDeployment(db, jobDeployment);
    if (!deployment) return;
    if (!(await needsRejectionHandling(deployment, job))) return;

    await handleExtensionRejected(db, deployment, job);
  },
  {
    fields: [JobsDocumentFields.EXTENSION_REJECTED],
    filters: {
      extension_rejected: { $eq: true },
      state: { $eq: JobState.RUNNING },
    },
  },
];
