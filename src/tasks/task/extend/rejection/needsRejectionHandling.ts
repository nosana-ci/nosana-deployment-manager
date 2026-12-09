import { address } from "@nosana/kit";

import { getKit } from "../../../../kit/index.js";
import { classifyJobForExtend } from "../chain/classifyJobForExtend.js";

import type { DeploymentDocument } from "../../../../types/index.js";

/**
 * Whether the job still needed extending when its node rejected them. A job
 * whose chain state cannot be read counts as needing it: rotating early costs
 * an overlap, while missing a rotation costs an outage.
 */
export async function needsRejectionHandling(
  deployment: Pick<DeploymentDocument, "strategy" | "timeout">,
  job: string
): Promise<boolean> {
  try {
    const onchain = await getKit().jobs.get(address(job));
    return classifyJobForExtend(deployment, onchain) === "rejected";
  } catch (error) {
    console.warn(`[extend] could not read rejected job ${job}, handling the rejection anyway`, error);
    return true;
  }
}
