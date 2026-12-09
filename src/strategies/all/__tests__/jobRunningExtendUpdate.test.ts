import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Db } from "mongodb";

import { DeploymentStatus, DeploymentStrategy, JobState, TaskType, type JobsDocument } from "../../../types/index.js";

const findDeployment = vi.fn();
const scheduleTask = vi.fn();
const jobsGet = vi.fn();
const getMarketJobTimeout = vi.fn();
const handleExtensionRejected = vi.fn();

vi.mock("@nosana/kit", () => ({
  address: (a: string) => a,
  JobState: { QUEUED: 0, RUNNING: 1, COMPLETED: 2, STOPPED: 3 },
}));
vi.mock("../../utils/shared.js", () => ({
  findDeployment: (...a: unknown[]) => findDeployment(...a),
}));
vi.mock("../../../tasks/scheduleTask.js", () => ({
  scheduleTask: (...a: unknown[]) => scheduleTask(...a),
}));
vi.mock("../../../kit/index.js", () => ({
  getKit: () => ({ jobs: { get: (...a: unknown[]) => jobsGet(...a) } }),
}));
vi.mock("../../../tasks/task/extend/rejection/handleExtensionRejected.js", () => ({
  handleExtensionRejected: (...a: unknown[]) => handleExtensionRejected(...a),
}));
vi.mock("../../../kit/marketTimeout.js", () => ({
  getMarketJobTimeout: (...a: unknown[]) => getMarketJobTimeout(...a),
}));

import { jobRunningExtendUpdate } from "../jobRunningExtendUpdate.js";

const [, handler] = jobRunningExtendUpdate;
const db = {} as Db;
const jobDoc = { deployment: "dep-1", job: "job-1", state: JobState.RUNNING, revision: 1 } as JobsDocument;

beforeEach(() => {
  findDeployment.mockReset();
  scheduleTask.mockReset().mockResolvedValue(true);
  jobsGet.mockReset().mockResolvedValue({
    market: "market-1",
    timeStart: 1_700_000_000,
    timeout: 3600,
    extensionRejected: false,
  });
  getMarketJobTimeout.mockReset().mockResolvedValue(3600);
  handleExtensionRejected.mockReset().mockResolvedValue(undefined);
});

describe("jobRunningExtendUpdate", () => {
  it("does not schedule EXTEND when SIMPLE timeout is within market max", async () => {
    findDeployment.mockResolvedValue({
      id: "dep-1",
      status: DeploymentStatus.RUNNING,
      strategy: DeploymentStrategy.SIMPLE,
      timeout: 60,
    });

    await handler(jobDoc, db);

    expect(scheduleTask).not.toHaveBeenCalled();
  });

  it("schedules EXTEND for SIMPLE and SCHEDULED when timeout exceeds market max", async () => {
    for (const strategy of [DeploymentStrategy.SIMPLE, DeploymentStrategy.SCHEDULED]) {
      scheduleTask.mockClear();
      findDeployment.mockResolvedValue({
        id: "dep-1",
        status: DeploymentStatus.RUNNING,
        strategy,
        timeout: 180,
      });

      await handler(jobDoc, db);

      // 1_700_000_000 + 3600 - 300 (5m buffer) = 1_700_003_300
      expect(scheduleTask).toHaveBeenCalledWith(
        db,
        TaskType.EXTEND,
        "dep-1",
        DeploymentStatus.RUNNING,
        new Date(1_700_003_300 * 1000),
        { job: "job-1", idempotent: true }
      );
    }
  });

  it("schedules EXTEND with rotation_time buffer when INFINITE timeout is omitted", async () => {
    findDeployment.mockResolvedValue({
      id: "dep-1",
      status: DeploymentStatus.RUNNING,
      strategy: DeploymentStrategy.INFINITE,
      timeout: undefined,
      rotation_time: 20,
    });

    await handler(jobDoc, db);

    // 1_700_000_000 + 3600 - 1200 (20m buffer) = 1_700_002_400
    expect(scheduleTask).toHaveBeenCalledWith(
      db,
      TaskType.EXTEND,
      "dep-1",
      DeploymentStatus.RUNNING,
      new Date(1_700_002_400 * 1000),
      { job: "job-1", idempotent: true }
    );
  });

  it("schedules EXTEND for SIMPLE-EXTEND even when timeout <= market max", async () => {
    jobsGet.mockResolvedValueOnce({
      market: "market-1",
      timeStart: 1_700_000_000,
      timeout: 1800,
      extensionRejected: false,
    });
    findDeployment.mockResolvedValue({
      id: "dep-1",
      status: DeploymentStatus.RUNNING,
      strategy: DeploymentStrategy["SIMPLE-EXTEND"],
      timeout: 30,
    });

    await handler(jobDoc, db);

    // 1_700_000_000 + 1800 - 180 (10% buffer) = 1_700_001_620
    expect(scheduleTask).toHaveBeenCalledWith(
      db,
      TaskType.EXTEND,
      "dep-1",
      DeploymentStatus.RUNNING,
      new Date(1_700_001_620 * 1000),
      { job: "job-1", idempotent: true }
    );
  });

  it("hands a job whose node already rejects extensions to rejection handling instead of scheduling EXTEND", async () => {
    jobsGet.mockResolvedValueOnce({
      state: 1,
      market: "market-1",
      timeStart: 1_700_000_000,
      timeout: 3600,
      extensionRejected: true,
    });
    findDeployment.mockResolvedValue({
      id: "dep-1",
      status: DeploymentStatus.RUNNING,
      strategy: DeploymentStrategy.INFINITE,
      timeout: undefined,
      rotation_time: 20,
    });

    await handler(jobDoc, db);

    expect(scheduleTask).not.toHaveBeenCalled();
    expect(handleExtensionRejected).toHaveBeenCalledWith(db, expect.objectContaining({ id: "dep-1" }), "job-1");
  });

  it("skips when on-chain job is already COMPLETED or STOPPED", async () => {
    for (const terminalState of [2, 3]) {
      jobsGet.mockResolvedValueOnce({
        state: terminalState,
        market: "market-1",
        timeStart: 1_700_000_000,
        timeout: 3600,
        extensionRejected: false,
      });
      findDeployment.mockResolvedValue({
        id: "dep-1",
        status: DeploymentStatus.RUNNING,
        strategy: DeploymentStrategy.INFINITE,
        timeout: undefined,
        rotation_time: 20,
      });

      await handler(jobDoc, db);
    }

    expect(scheduleTask).not.toHaveBeenCalled();
  });
});
