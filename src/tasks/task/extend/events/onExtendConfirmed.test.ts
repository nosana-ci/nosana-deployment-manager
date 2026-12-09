import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Db } from "mongodb";

import { DeploymentStrategy, TaskType } from "../../../../types/index.js";
import type { EventsCollection, OutstandingTasksDocument } from "../../../../types/index.js";

const scheduleTask = vi.fn();
const jobsGet = vi.fn();
const getMarketJobTimeout = vi.fn();
const handleTaskExtensionRejected = vi.fn();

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
vi.mock("../../../scheduleTask.js", () => ({ scheduleTask: (...a: unknown[]) => scheduleTask(...a) }));
vi.mock("../rejection/handleTaskExtensionRejected.js", () => ({
  handleTaskExtensionRejected: (...a: unknown[]) => handleTaskExtensionRejected(...a),
}));

import { onExtendConfirmed } from "./onExtendConfirmed.js";

const baseTask = (over: Record<string, unknown> = {}) =>
  ({
    deploymentId: "dep-1",
    deployment: {
      status: "RUNNING",
      strategy: DeploymentStrategy["SIMPLE-EXTEND"],
      timeout: 60,
      ...over,
    },
  }) as unknown as OutstandingTasksDocument;

const insertOne = vi.fn(async () => ({ acknowledged: true }));
const events = { insertOne } as unknown as EventsCollection;
const db = {} as Db;

beforeEach(() => {
  scheduleTask.mockReset();
  handleTaskExtensionRejected.mockReset().mockResolvedValue(undefined);
  insertOne.mockClear();
  getMarketJobTimeout.mockReset().mockResolvedValue(3600);
  jobsGet.mockReset().mockResolvedValue({
    state: 1, // RUNNING
    market: "market-1",
    timeStart: 1_700_000_000,
    timeout: 6900,
    extensionRejected: false,
  });
});

describe("onExtendConfirmed", () => {
  it("schedules the next extend anchored to on-chain timeStart + timeout - buffer and logs success", async () => {
    scheduleTask.mockResolvedValueOnce(true);

    await onExtendConfirmed(events, baseTask(), db, "sig-1", "job-1");

    // 1_700_000_000 + 6900 - 300 (5m buffer for 60m period) = 1_700_006_600
    expect(scheduleTask).toHaveBeenCalledWith(
      db,
      TaskType.EXTEND,
      "dep-1",
      "RUNNING",
      new Date(1_700_006_600 * 1000),
      { job: "job-1", idempotent: true }
    );
    expect(insertOne).toHaveBeenCalledOnce();
  });

  it("stops scheduling once a bounded strategy (SIMPLE/SCHEDULED/INFINITE with timeout) meets its target", async () => {
    // Target is 120m = 7200s, on-chain timeout reached 7200s
    jobsGet.mockResolvedValueOnce({
      state: 1,
      market: "market-1",
      timeStart: 1_700_000_000,
      timeout: 7200,
      extensionRejected: false,
    });

    await onExtendConfirmed(
      events,
      baseTask({ strategy: DeploymentStrategy.SIMPLE, timeout: 120 }),
      db,
      "sig-1",
      "job-1"
    );

    expect(scheduleTask).not.toHaveBeenCalled();
    expect(insertOne).toHaveBeenCalledOnce();
  });

  it("continues scheduling when a bounded strategy is still below its target timeout", async () => {
    scheduleTask.mockResolvedValueOnce(true);
    // Target is 180m = 10800s, on-chain timeout is only 6900s
    await onExtendConfirmed(
      events,
      baseTask({ strategy: DeploymentStrategy.SIMPLE, timeout: 180 }),
      db,
      "sig-1",
      "job-1"
    );

    expect(scheduleTask).toHaveBeenCalledOnce();
    expect(insertOne).toHaveBeenCalledOnce();
  });

  it("continues scheduling indefinitely when timeout is omitted (INFINITE extend-forever) with rotation_time buffer", async () => {
    scheduleTask.mockResolvedValueOnce(true);

    await onExtendConfirmed(
      events,
      baseTask({ strategy: DeploymentStrategy.INFINITE, timeout: undefined, rotation_time: 20 }),
      db,
      "sig-1",
      "job-1"
    );

    // 1_700_000_000 + 6900 - 1200 (20m rotation_time buffer) = 1_700_005_700
    expect(scheduleTask).toHaveBeenCalledWith(
      db,
      TaskType.EXTEND,
      "dep-1",
      "RUNNING",
      new Date(1_700_005_700 * 1000),
      { job: "job-1", idempotent: true }
    );
  });

  it("a reclaim replay (next extend already pending) does NOT double-schedule or double-log", async () => {
    scheduleTask.mockResolvedValueOnce(false);

    await onExtendConfirmed(events, baseTask(), db, "sig-1", "job-1");

    expect(scheduleTask).toHaveBeenCalledOnce();
    expect(insertOne).not.toHaveBeenCalled();
  });

  it("a tx-less confirm (terminal-job no-op) ends the cycle: no reschedule, no log", async () => {
    await onExtendConfirmed(events, baseTask(), db, "", "job-1");

    expect(scheduleTask).not.toHaveBeenCalled();
    expect(insertOne).not.toHaveBeenCalled();
  });

  it("hands a job whose node rejected further extensions to rejection handling instead of ending the chain silently", async () => {
    jobsGet.mockResolvedValueOnce({
      state: 1,
      market: "market-1",
      timeStart: 1_700_000_000,
      timeout: 6900,
      extensionRejected: true,
    });
    const task = baseTask({ strategy: DeploymentStrategy.INFINITE, timeout: 600, rotation_time: 20 });

    await onExtendConfirmed(events, task, db, "sig-1", "job-1");

    expect(handleTaskExtensionRejected).toHaveBeenCalledWith(db, task);
    expect(scheduleTask).not.toHaveBeenCalled();
    expect(insertOne).toHaveBeenCalledOnce();
  });

  it("schedules a short re-check when the job cannot be read after confirm", async () => {
    scheduleTask.mockResolvedValueOnce(true);
    jobsGet.mockRejectedValueOnce(new Error("rpc down"));
    const before = Date.now();

    await onExtendConfirmed(events, baseTask(), db, "sig-1", "job-1");

    const dueAt = scheduleTask.mock.calls[0][4] as Date;
    expect(dueAt.getTime()).toBeGreaterThanOrEqual(before + 60_000);
    expect(insertOne).toHaveBeenCalledOnce();
  });
});
