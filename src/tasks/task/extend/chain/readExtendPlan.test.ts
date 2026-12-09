import { describe, it, expect, vi, beforeEach } from "vitest";

import { DeploymentStrategy } from "../../../../types/index.js";

const jobsGet = vi.fn();
const getMarketJobTimeout = vi.fn();

vi.mock("@nosana/kit", () => ({
  address: (a: string) => a,
  JobState: { QUEUED: 0, RUNNING: 1, COMPLETED: 2, STOPPED: 3 },
}));
vi.mock("../../../../kit/index.js", () => ({
  getKit: () => ({ jobs: { get: (...a: unknown[]) => jobsGet(...a) } }),
}));
vi.mock("../../../../kit/marketTimeout.js", () => ({
  getMarketJobTimeout: (...a: unknown[]) => getMarketJobTimeout(...a),
}));

import { readExtendPlan } from "./readExtendPlan.js";

const simple = { strategy: DeploymentStrategy.SIMPLE, timeout: 120, rotation_time: 20 } as const;
const job = (over: Record<string, unknown> = {}) => ({
  state: 1,
  market: "m-1",
  timeStart: 1_700_000_000,
  timeout: 3600,
  extensionRejected: false,
  ...over,
});

beforeEach(() => {
  jobsGet.mockReset().mockResolvedValue(job());
  getMarketJobTimeout.mockReset().mockResolvedValue(3600);
});

describe("readExtendPlan", () => {
  it("plans the next EXTEND `buffer` before the job's on-chain end", async () => {
    // 1_700_000_000 + 3600 - 300 (5m buffer for a 60m period)
    expect(await readExtendPlan(simple, "job-1")).toMatchObject({
      plan: { kind: "due", at: new Date(1_700_003_300 * 1000) },
    });
  });

  it("stops without reading the market once the target is met", async () => {
    jobsGet.mockResolvedValueOnce(job({ timeout: 7200 }));

    expect((await readExtendPlan(simple, "job-1")).plan).toEqual({ kind: "stop" });
    expect(getMarketJobTimeout).not.toHaveBeenCalled();
  });

  it("reports a rejection the job still needed extending past", async () => {
    jobsGet.mockResolvedValueOnce(job({ extensionRejected: true }));

    expect((await readExtendPlan(simple, "job-1")).plan).toEqual({ kind: "rejected" });
  });

  it("plans a short re-check, with no chain state, when the job cannot be read", async () => {
    jobsGet.mockRejectedValueOnce(new Error("rpc down"));
    const before = Date.now();

    const { plan, onchain } = await readExtendPlan(simple, "job-1");

    expect(onchain).toBeNull();
    expect(plan.kind === "due" && plan.at.getTime()).toBeGreaterThanOrEqual(before + 60_000);
  });
});
