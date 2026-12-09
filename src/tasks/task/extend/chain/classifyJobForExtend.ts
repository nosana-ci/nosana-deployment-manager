import { JobState as KitJobState } from "@nosana/kit";

import { shouldContinueExtending } from "../../../utils/timeoutBounds.js";

import type { OnchainJob } from "../../../../kit/index.js";
import type { DeploymentDocument } from "../../../../types/index.js";

/**
 * Where a job stands for its EXTEND chain:
 *   - settled    — completed or stopped; nothing left to extend.
 *   - target_met — its on-chain timeout already covers the deployment's timeout.
 *   - queued     — not running yet, so it has no run account to extend.
 *   - extendable — running and short of its target.
 */
export type JobExtendState = "settled" | "target_met" | "queued" | "extendable";

/** Classify a job for its EXTEND chain. */
export function classifyJobForExtend(
  deployment: Pick<DeploymentDocument, "strategy" | "timeout">,
  onchain: Pick<OnchainJob, "state" | "timeout">
): JobExtendState {
  if (onchain.state === KitJobState.COMPLETED || onchain.state === KitJobState.STOPPED) return "settled";
  if (!shouldContinueExtending(deployment, Number(onchain.timeout))) return "target_met";
  if (onchain.state === KitJobState.QUEUED) return "queued";
  return "extendable";
}
