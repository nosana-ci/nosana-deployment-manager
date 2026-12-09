import { address } from "@nosana/kit";

import { getKit, type OnchainJob } from "../../../../kit/index.js";
import { getMarketJobTimeout } from "../../../../kit/marketTimeout.js";
import { computeExtendDueAt } from "../../../utils/timeoutBounds.js";
import { classifyJobForExtend } from "./classifyJobForExtend.js";

import type { DeploymentDocument } from "../../../../types/index.js";

/** How long to wait before re-checking a job whose chain state could not be read. */
const RPC_FALLBACK_DELAY_MS = 60_000;

/** The next step of a running job's EXTEND chain. */
export type ExtendPlan = { kind: "stop" } | { kind: "rejected" } | { kind: "due"; at: Date };

/**
 * Read a job's chain state and plan its next EXTEND. A failed read never drops
 * a needed chain: it plans a re-check shortly, and `runExtendTask` re-reads the
 * chain then and stops cleanly when nothing is needed. `onchain` is null when
 * the read failed.
 */
export async function readExtendPlan(
  deployment: Pick<DeploymentDocument, "strategy" | "timeout" | "rotation_time">,
  job: string
): Promise<{ plan: ExtendPlan; onchain: OnchainJob | null }> {
  try {
    const onchain = await getKit().jobs.get(address(job));
    const state = classifyJobForExtend(deployment, onchain);
    if (state === "settled" || state === "target_met") return { plan: { kind: "stop" }, onchain };
    if (state === "rejected") return { plan: { kind: "rejected" }, onchain };

    const at = computeExtendDueAt({
      deployment,
      timeStartSeconds: Number(onchain.timeStart),
      currentJobTimeoutSeconds: Number(onchain.timeout),
      marketTimeoutSeconds: await getMarketJobTimeout(String(onchain.market)),
    });
    return { plan: { kind: "due", at }, onchain };
  } catch (error) {
    console.warn(`[extend] could not read job ${job}, re-checking in ${RPC_FALLBACK_DELAY_MS / 1000}s`, error);
    return { plan: { kind: "due", at: new Date(Date.now() + RPC_FALLBACK_DELAY_MS) }, onchain: null };
  }
}
