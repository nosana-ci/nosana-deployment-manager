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
import type { SimulatedJob } from "./harness/simulatedChain.js";

const HOUR = 3600;
const MINUTE = 60;

/** Extends the deployment manager asked for beyond what the program would grant. */
const overCap = (job: SimulatedJob) => job.extends.filter((e) => e.requestedTimeout > e.cap);

afterEach(() => {
  vi.useRealTimers();
});

/**
 * The jobs program never lets a job hold more than one market `jobTimeout` of
 * unworked time, so a deployment longer than that is listed for one period and
 * extended a period at a time. In bounds means: the LIST fits the market, no
 * EXTEND asks for more than the program's cap, the job never runs out before
 * the deployment's timeout, and it never runs past it.
 */
describe("EXTEND chain stays in bounds", () => {
  it("SIMPLE, 3h on a 1h market: extended a period at a time, ends at exactly 3h", async () => {
    const scenario = createScenario({ strategy: DeploymentStrategy.SIMPLE, timeout: 180, marketJobTimeout: HOUR });

    await scenario.start();
    await scenario.runFor(4 * HOUR);

    expect(scenario.timeline()).toMatchInlineSnapshot(`
      [
        "0:00:00  LIST job#1 for 60m",
        "0:00:00  job#1 starts running",
        "0:00:00  DM LIST task: COMPLETED",
        "0:55:00  EXTEND job#1 60m -> 115m",
        "0:55:00  DM EXTEND task: COMPLETED",
        "1:50:00  EXTEND job#1 115m -> 170m",
        "1:50:00  DM EXTEND task: COMPLETED",
        "2:45:00  EXTEND job#1 170m -> 180m",
        "2:45:00  DM EXTEND task: COMPLETED",
        "3:00:00  job#1 ran out after 180m",
      ]
    `);
    const [job] = scenario.chain.jobs();
    expect(job.listedTimeout).toBe(HOUR);
    expect(overCap(job)).toEqual([]);
    expect(job.endedAt! - job.timeStart).toBe(3 * HOUR);
    expect(await scenario.pendingTasks()).toEqual([]);
  });

  it("SIMPLE, 45m on a 1h market: listed for 45m and never extended", async () => {
    const scenario = createScenario({ strategy: DeploymentStrategy.SIMPLE, timeout: 45, marketJobTimeout: HOUR });

    await scenario.start();
    await scenario.runFor(HOUR);

    expect(scenario.timeline()).toMatchInlineSnapshot(`
      [
        "0:00:00  LIST job#1 for 45m",
        "0:00:00  job#1 starts running",
        "0:00:00  DM LIST task: COMPLETED",
        "0:45:00  job#1 ran out after 45m",
      ]
    `);
    const [job] = scenario.chain.jobs();
    expect(job.extends).toEqual([]);
    expect(job.endedAt! - job.timeStart).toBe(45 * MINUTE);
  });

  it("INFINITE, 4h with a 20m rotation: extends early enough to rotate, ends at exactly 4h", async () => {
    const scenario = createScenario({
      strategy: DeploymentStrategy.INFINITE,
      timeout: 240,
      rotationTime: 20,
      marketJobTimeout: HOUR,
    });

    await scenario.start();
    await scenario.runFor(5 * HOUR);

    expect(scenario.timeline()).toMatchInlineSnapshot(`
      [
        "0:00:00  LIST job#1 for 60m",
        "0:00:00  job#1 starts running",
        "0:00:00  DM LIST task: COMPLETED",
        "0:40:00  EXTEND job#1 60m -> 100m",
        "0:40:00  DM EXTEND task: COMPLETED",
        "1:20:00  EXTEND job#1 100m -> 140m",
        "1:20:00  DM EXTEND task: COMPLETED",
        "2:00:00  EXTEND job#1 140m -> 180m",
        "2:00:00  DM EXTEND task: COMPLETED",
        "2:40:00  EXTEND job#1 180m -> 220m",
        "2:40:00  DM EXTEND task: COMPLETED",
        "3:20:00  EXTEND job#1 220m -> 240m",
        "3:20:00  DM EXTEND task: COMPLETED",
        "4:00:00  job#1 ran out after 240m",
      ]
    `);
    const [job] = scenario.chain.jobs();
    expect(overCap(job)).toEqual([]);
    // Every extend lands at least the rotation time before the job would have run out.
    const timeoutsBefore = [job.listedTimeout, ...job.extends.map((e) => e.grantedTimeout)];
    job.extends.forEach(({ at }, i) => {
      expect(job.timeStart + timeoutsBefore[i] - at).toBeGreaterThanOrEqual(20 * MINUTE);
    });
    expect(job.endedAt! - job.timeStart).toBe(4 * HOUR);
  });

  it("SIMPLE-EXTEND with no timeout: keeps one period of unworked time ahead, indefinitely", async () => {
    const scenario = createScenario({ strategy: DeploymentStrategy["SIMPLE-EXTEND"], marketJobTimeout: HOUR });

    await scenario.start();
    await scenario.runFor(6 * HOUR);

    const [job] = scenario.chain.jobs();
    expect(job.endedAt).toBeUndefined();
    expect(job.extends).toHaveLength(6);
    expect(overCap(job)).toEqual([]);
    // The program's guarantee the chain relies on: never more than one period paid ahead.
    expect(job.timeStart + job.timeout - Math.floor(Date.now() / 1000)).toBeLessThanOrEqual(HOUR);
  });
});
