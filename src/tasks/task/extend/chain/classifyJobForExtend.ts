import { JobState as KitJobState } from "@nosana/kit";

import { shouldContinueExtending } from "../../../utils/timeoutBounds.js";

import type { OnchainJob } from "../../../../kit/index.js";
import type { DeploymentDocument } from "../../../../types/index.js";

/**
 * Where a job stands for its EXTEND chain:
 *   - settled    — completed or stopped; nothing left to extend.
 *   - target_met — its on-chain timeout already covers the deployment's timeout.
 *   - rejected   — its node refuses further extensions while it still needs them.
 *   - queued     — not running yet, so it has no run account to extend.
 *   - extendable — running and short of its target.
 */
export type JobExtendState = "settled" | "target_met" | "rejected" | "queued" | "extendable";

/**
 * Classify a job for its EXTEND chain. The target is checked before the
 * rejection: a job already paid for its whole lifetime runs it out, so a node
 * rejecting extensions on it must not trigger an early rotation.
 */
export function classifyJobForExtend(
  deployment: Pick<DeploymentDocument, "strategy" | "timeout">,
  onchain: Pick<OnchainJob, "state" | "extensionRejected" | "timeout">
): JobExtendState {
  if (onchain.state === KitJobState.COMPLETED || onchain.state === KitJobState.STOPPED) return "settled";
  if (!shouldContinueExtending(deployment, Number(onchain.timeout))) return "target_met";
  if (onchain.extensionRejected) return "rejected";
  if (onchain.state === KitJobState.QUEUED) return "queued";
  return "extendable";
}
