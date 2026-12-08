import { getConfig } from "../../../config/index.js";

import type { OutstandingTasksDocument } from "../../../types/index.js";

/**
 * The IPFS hash a LIST posts for a revision: the confidential placeholder pin,
 * or the revision's own `ipfs_definition_hash`, which the write paths keep
 * ready (the deployment's SSH keys are already merged into it when set).
 */
export function resolveListDefinitionHash(
  deployment: Pick<OutstandingTasksDocument["deployment"], "confidential">,
  revisions: OutstandingTasksDocument["revisions"],
  listed: number
): string {
  if (deployment.confidential) return getConfig().confidential_ipfs_pin;

  const revision = revisions.find(({ revision }) => revision === listed);
  if (!revision) throw new Error(`Revision ${listed} not found`);

  return revision.ipfs_definition_hash;
}
