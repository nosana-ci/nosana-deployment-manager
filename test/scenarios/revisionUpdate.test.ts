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
 * A revision change reaches a running job through its node, off-chain: nothing
 * is listed, stopped or extended for it, and the job keeps the schedule it had.
 */
describe("a revision change updates running jobs in place", () => {
  it("SIMPLE, 3h on a 1h market: the job runs the new definition and its EXTEND chain is untouched", async () => {
    const scenario = createScenario({ strategy: DeploymentStrategy.SIMPLE, timeout: 180, marketJobTimeout: HOUR });

    await scenario.start();
    await scenario.runFor(30 * MINUTE);
    await scenario.changeRevision();
    await scenario.runFor(4 * HOUR);

    expect(scenario.timeline()).toMatchInlineSnapshot(`
      [
        "0:00:00  LIST job#1 for 60m",
        "0:00:00  job#1 starts running",
        "0:00:00  DM LIST task: COMPLETED",
        "0:30:00  node of job#1 now runs image:2, in place",
        "0:30:00  revision 2 made active",
        "0:30:00  DM UPDATE task: COMPLETED",
        "0:30:00  DM STOP task: COMPLETED",
        "0:55:00  EXTEND job#1 60m -> 115m",
        "0:55:00  DM EXTEND task: COMPLETED",
        "1:50:00  EXTEND job#1 115m -> 170m",
        "1:50:00  DM EXTEND task: COMPLETED",
        "2:45:00  EXTEND job#1 170m -> 180m",
        "2:45:00  DM EXTEND task: COMPLETED",
        "3:00:00  job#1 ran out after 180m",
      ]
    `);
    expect(await scenario.jobRevisions()).toEqual([2]);
    expect(scenario.events("JOB_DEFINITION_UPDATED")).toHaveLength(1);
  });

  it("SIMPLE-EXTEND, 1h chunks: a busy node is retried on the backoff until it takes the new definition", async () => {
    const scenario = createScenario({ strategy: DeploymentStrategy["SIMPLE-EXTEND"], timeout: 60, marketJobTimeout: HOUR });

    await scenario.start();
    await scenario.runFor(30 * MINUTE);
    scenario.chain.busyNode(scenario.chain.jobs()[0].address, 2);
    await scenario.changeRevision();
    await scenario.runUntil("1:30:00");

    expect(scenario.timeline()).toMatchInlineSnapshot(`
      [
        "0:00:00  LIST job#1 for 60m",
        "0:00:00  job#1 starts running",
        "0:00:00  DM LIST task: COMPLETED",
        "0:30:00  node of job#1 busy, turns away image:2",
        "0:30:00  revision 2 made active",
        "0:30:00  DM UPDATE task: RETRY (again in 0m30s)",
        "0:30:00  DM STOP task: COMPLETED",
        "0:30:30  node of job#1 busy, turns away image:2",
        "0:30:30  DM UPDATE task: RETRY (again in 1m)",
        "0:31:30  node of job#1 now runs image:2, in place",
        "0:31:30  DM UPDATE task: COMPLETED",
        "0:55:00  EXTEND job#1 60m -> 115m",
        "0:55:00  DM EXTEND task: COMPLETED",
      ]
    `);
    expect(await scenario.jobRevisions()).toEqual([2]);
    expect(scenario.events("JOB_DEFINITION_UPDATE_FAILED")).toHaveLength(2);
  });
});
