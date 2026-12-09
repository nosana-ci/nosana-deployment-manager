import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/kit/index.js", async () => (await import("./harness/scenarioModules.js")).kitModule);
vi.mock("../../src/repositories/index.js", async () => (await import("./harness/scenarioModules.js")).repositoriesModule);
vi.mock("../../src/vault/decrypt.js", async () => (await import("./harness/scenarioModules.js")).decryptModule);
vi.mock("../../src/worker/Worker.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  VaultWorker: (await import("./harness/scenarioModules.js")).VaultWorker,
}));

import { DeploymentStrategy } from "../../src/types/index.js";
import { createScenario } from "./harness/scenario.js";

const HOUR = 3600;
const MINUTE = 60;

afterEach(() => {
  vi.useRealTimers();
});

/**
 * The market authority can change a market's `jobTimeout` at any time, and the
 * deployment manager caches it for up to a minute (longer when a market
 * account update is missed). Each scenario changes the market just after the
 * cache was warmed, so the manager acts on the old value, and checks the
 * deployment still gets exactly the runtime it asked for.
 */
describe("market jobTimeout changes under a stale cache", () => {
  it("raised 1h -> 2h just before an extend: that extend is smaller than allowed, the job still ends at exactly 3h", async () => {
    const scenario = createScenario({ strategy: DeploymentStrategy.SIMPLE, timeout: 180, marketJobTimeout: HOUR });
    await scenario.start();

    await scenario.runUntil("0:54:30");
    await scenario.warmMarketCache();
    scenario.chain.setMarketJobTimeout(scenario.market, 2 * HOUR);
    await scenario.runFor(4 * HOUR);

    expect(scenario.timeline()).toMatchInlineSnapshot(`
      [
        "0:00:00  LIST job#1 for 60m",
        "0:00:00  job#1 starts running",
        "0:00:00  DM LIST task: COMPLETED",
        "0:54:30  market jobTimeout set to 120m",
        "0:55:00  EXTEND job#1 60m -> 115m",
        "0:55:00  DM EXTEND task: COMPLETED",
        "1:50:00  EXTEND job#1 115m -> 180m",
        "1:50:00  DM EXTEND task: COMPLETED",
        "3:00:00  job#1 ran out after 180m",
      ]
    `);
    const [job] = scenario.chain.jobs();
    expect(job.endedAt! - job.timeStart).toBe(3 * HOUR);
  });

  it("lowered 1h -> 30m just before an extend: the program caps that extend, the chain adapts, the job ends at exactly 3h", async () => {
    const scenario = createScenario({ strategy: DeploymentStrategy.SIMPLE, timeout: 180, marketJobTimeout: HOUR });
    await scenario.start();

    await scenario.runUntil("0:54:30");
    await scenario.warmMarketCache();
    scenario.chain.setMarketJobTimeout(scenario.market, 30 * MINUTE);
    await scenario.runFor(4 * HOUR);

    expect(scenario.timeline()).toMatchInlineSnapshot(`
      [
        "0:00:00  LIST job#1 for 60m",
        "0:00:00  job#1 starts running",
        "0:00:00  DM LIST task: COMPLETED",
        "0:54:30  market jobTimeout set to 30m",
        "0:55:00  EXTEND job#1 60m -> 85m (asked 115m, program capped it)",
        "0:55:00  DM EXTEND task: COMPLETED",
        "1:20:00  EXTEND job#1 85m -> 110m",
        "1:20:00  DM EXTEND task: COMPLETED",
        "1:47:00  EXTEND job#1 110m -> 137m",
        "1:47:00  DM EXTEND task: COMPLETED",
        "2:14:00  EXTEND job#1 137m -> 164m",
        "2:14:00  DM EXTEND task: COMPLETED",
        "2:41:00  EXTEND job#1 164m -> 180m",
        "2:41:00  DM EXTEND task: COMPLETED",
        "3:00:00  job#1 ran out after 180m",
      ]
    `);
    const [job] = scenario.chain.jobs();
    expect(job.endedAt! - job.timeStart).toBe(3 * HOUR);
    // Only the extend made from the stale value asked past the program's cap.
    expect(job.extends.filter((e) => e.requestedTimeout > e.cap)).toHaveLength(1);
  });

  it("lowered 1h -> 5m, below what the job already holds: the extend is refused, deferred and retried, no gap", async () => {
    const scenario = createScenario({ strategy: DeploymentStrategy.SIMPLE, timeout: 150, marketJobTimeout: HOUR });
    await scenario.start();

    await scenario.runUntil("1:49:30");
    await scenario.warmMarketCache();
    scenario.chain.setMarketJobTimeout(scenario.market, 5 * MINUTE);
    await scenario.runFor(2 * HOUR);

    expect(scenario.timeline()).toMatchInlineSnapshot(`
      [
        "0:00:00  LIST job#1 for 60m",
        "0:00:00  job#1 starts running",
        "0:00:00  DM LIST task: COMPLETED",
        "0:55:00  EXTEND job#1 60m -> 115m",
        "0:55:00  DM EXTEND task: COMPLETED",
        "1:49:30  market jobTimeout set to 5m",
        "1:50:00  EXTEND job#1 to 150m rejected: JobTimeoutNotGreater",
        "1:50:00  DM EXTEND task: COMPLETED",
        "1:51:00  EXTEND job#1 115m -> 116m",
        "1:51:00  DM EXTEND task: COMPLETED",
        "1:55:00  EXTEND job#1 116m -> 120m",
        "1:55:00  DM EXTEND task: COMPLETED",
        "1:59:00  EXTEND job#1 120m -> 124m",
        "1:59:00  DM EXTEND task: COMPLETED",
        "2:03:00  EXTEND job#1 124m -> 128m",
        "2:03:00  DM EXTEND task: COMPLETED",
        "2:07:00  EXTEND job#1 128m -> 132m",
        "2:07:00  DM EXTEND task: COMPLETED",
        "2:11:00  EXTEND job#1 132m -> 136m",
        "2:11:00  DM EXTEND task: COMPLETED",
        "2:15:00  EXTEND job#1 136m -> 140m",
        "2:15:00  DM EXTEND task: COMPLETED",
        "2:19:00  EXTEND job#1 140m -> 144m",
        "2:19:00  DM EXTEND task: COMPLETED",
        "2:23:00  EXTEND job#1 144m -> 148m",
        "2:23:00  DM EXTEND task: COMPLETED",
        "2:27:00  EXTEND job#1 148m -> 150m",
        "2:27:00  DM EXTEND task: COMPLETED",
        "2:30:00  job#1 ran out after 150m",
      ]
    `);
    const [job] = scenario.chain.jobs();
    expect(job.endedAt! - job.timeStart).toBe(150 * MINUTE);
  });

  it("lowered before the first LIST (self-custody): the LIST is re-clamped to the new market timeout and the deployment runs its 3h", async () => {
    const scenario = createScenario({ strategy: DeploymentStrategy.SIMPLE, timeout: 180, marketJobTimeout: HOUR });
    await scenario.warmMarketCache();
    scenario.chain.setMarketJobTimeout(scenario.market, 30 * MINUTE);

    await scenario.start();
    await scenario.runFor(4 * HOUR);

    expect(scenario.timeline()).toMatchInlineSnapshot(`
      [
        "0:00:00  market jobTimeout set to 30m",
        "0:00:00  LIST for 60m (market allows 30m) rejected: JobTimeoutTooLarge",
        "0:00:00  DM LIST task: RETRY (again in 0m30s)",
        "0:00:30  LIST job#1 for 30m",
        "0:00:30  job#1 starts running",
        "0:00:30  DM LIST task: COMPLETED",
        "0:27:30  EXTEND job#1 30m -> 57m",
        "0:27:30  DM EXTEND task: COMPLETED",
        "0:54:30  EXTEND job#1 57m -> 84m",
        "0:54:30  DM EXTEND task: COMPLETED",
        "1:21:30  EXTEND job#1 84m -> 111m",
        "1:21:30  DM EXTEND task: COMPLETED",
        "1:48:30  EXTEND job#1 111m -> 138m",
        "1:48:30  DM EXTEND task: COMPLETED",
        "2:15:30  EXTEND job#1 138m -> 165m",
        "2:15:30  DM EXTEND task: COMPLETED",
        "2:42:30  EXTEND job#1 165m -> 180m",
        "2:42:30  DM EXTEND task: COMPLETED",
        "3:00:30  job#1 ran out after 180m",
      ]
    `);
    const [job] = scenario.chain.jobs();
    expect(job?.listedTimeout).toBe(30 * MINUTE);
    expect(job.endedAt! - job.timeStart).toBe(3 * HOUR);
    expect(await scenario.deploymentStatus()).toBe("RUNNING");
  });

  it("lowered before the first LIST (API key): the frozen LIST cannot land, and the deployment says why once", async () => {
    const scenario = createScenario({
      strategy: DeploymentStrategy.SIMPLE,
      timeout: 180,
      marketJobTimeout: HOUR,
      vault: "api-key",
    });
    await scenario.warmMarketCache();
    scenario.chain.setMarketJobTimeout(scenario.market, 30 * MINUTE);

    await scenario.start();
    await scenario.runFor(10 * MINUTE);

    expect(scenario.events("JOB_LIST_ERROR").map((e) => e.message)).toEqual([
      expect.stringContaining("The LIST timeout of 3600s exceeds the jobTimeout of 1800s in market"),
    ]);
    // Still a known limit of the API-key path: the client-manager re-sends the
    // frozen request until the in-flight retries run out.
    expect(scenario.chain.jobs()).toEqual([]);
    expect(await scenario.deploymentStatus()).toBe("ERROR");
  });
});
