import type { DeploymentDocument, JobsDocument } from "../../types/index.js";

/** What a revision change's delist depends on: the revision it is for, and whether the deployment is confidential. */
export type RevisionChange = Pick<DeploymentDocument, "confidential" | "active_revision">;

/**
 * Whether a revision change delists the job and lists a replacement, rather
 * than updating it in place: a job no node has started (`time_start` is 0
 * until one does) of an older revision, on a public deployment. Its node will
 * run the definition its on-chain IPFS hash names, which is the old one. A
 * confidential job fetches its definition from the deployment manager when it
 * starts, so it is served the active revision instead (see `jobDefinitionHandler`).
 */
export function isDelistedOnRevisionChange(
  job: Pick<JobsDocument, "revision" | "time_start">,
  deployment: RevisionChange
): boolean {
  return !deployment.confidential && job.revision !== deployment.active_revision && job.time_start === 0;
}
