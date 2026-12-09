import { describe, it, expect, vi, beforeEach } from "vitest";
import { ObjectId, type Db } from "mongodb";

import { DeploymentStrategy, TaskType } from "../../../types/index.js";
import type { DeploymentDocument, OutstandingTasksDocument, TaskDocument } from "../../../types/index.js";

const reconcileUnits = vi.fn();
const checkTaskWanted = vi.fn();
const tasksUpdateOne = vi.fn();
const deploymentsUpdateOne = vi.fn();
const eventsInsertOne = vi.fn();
const jobsGet = vi.fn();
const getMarketJobTimeout = vi.fn();
const scheduleTask = vi.fn();
const handleTaskExtensionRejected = vi.fn();
const archiveBannedOwner = vi.fn();

vi.mock("@nosana/kit", () => ({
  address: (a: string) => a,
  JobState: { QUEUED: 0, RUNNING: 1, COMPLETED: 2, STOPPED: 3 },
}));
vi.mock("../../../kit/index.js", () => ({
  getKit: () => ({ jobs: { get: (...a: unknown[]) => jobsGet(...a) } }),
}));
vi.mock("../../../kit/marketTimeout.js", () => ({
  getMarketJobTimeout: (...a: unknown[]) => getMarketJobTimeout(...a),
}));
vi.mock("../../scheduleTask.js", () => ({
  scheduleTask: (...a: unknown[]) => scheduleTask(...a),
}));
vi.mock("./rejection/handleTaskExtensionRejected.js", () => ({
  handleTaskExtensionRejected: (...a: unknown[]) => handleTaskExtensionRejected(...a),
}));
vi.mock("../retry/index.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  archiveBannedOwner: (...a: unknown[]) => archiveBannedOwner(...a),
}));
vi.mock("../../execution/orchestrate/index.js", () => ({
  reconcileUnits: (...a: unknown[]) => reconcileUnits(...a),
}));
vi.mock("../../queue/wanted/index.js", () => ({
  checkTaskWanted: (...a: unknown[]) => checkTaskWanted(...a),
}));
vi.mock("../../../worker/Worker.js", () => ({ VaultWorker: vi.fn() }));
vi.mock("../../../repositories/index.js", () => ({
  getRepository: (name: string) => ({
    collection:
      name === "tasks"
        ? { updateOne: (...a: unknown[]) => tasksUpdateOne(...a) }
        : name === "events"
          ? { insertOne: (...a: unknown[]) => eventsInsertOne(...a) }
          : { updateOne: (...a: unknown[]) => deploymentsUpdateOne(...a) },
  }),
}));

import { VaultWorker } from "../../../worker/Worker.js";
import { runExtendTask } from "./run.js";

const db = {} as Db;

/** Overrides for the deployment's fields; anything left out takes the INFINITE default below. */
type DeploymentOverrides = { [K in keyof DeploymentDocument]?: unknown };

function makeTask(over: Partial<TaskDocument> & { deployment?: DeploymentOverrides } = {}) {
  const { deployment: depOver = {}, ...rest } = over;
  const strategy = depOver.strategy ?? DeploymentStrategy.INFINITE;
  return {
    _id: new ObjectId(),
    task: "EXTEND",
    deploymentId: "dep-1",
    job: "job-1",
    inflight_retries: 0,
    jobs: [{ job: "job-1", revision: 1 }],
    deployment: {
      id: "dep-1",
      status: "RUNNING",
      strategy,
      timeout: 240,
      active_revision: 1,
      // Only an INFINITE deployment has a rotation time.
      ...(strategy === DeploymentStrategy.INFINITE && { rotation_time: 20 }),
      vault: { vault_key: "k" },
      owner: "o",
      ...depOver,
    },
    ...rest,
  } as unknown as OutstandingTasksDocument;
}

beforeEach(() => {
  reconcileUnits.mockReset().mockImplementation(async ({ makeWorker }: { makeWorker: (c: number, s: number) => unknown }) => {
    await makeWorker(1, 0);
    return { confirmed: 0, errored: 0, aborted: false, retry: false };
  });
  checkTaskWanted.mockReset().mockResolvedValue(true);
  tasksUpdateOne.mockReset().mockResolvedValue({ acknowledged: true });
  deploymentsUpdateOne.mockReset().mockResolvedValue({});
  eventsInsertOne.mockReset().mockResolvedValue({ acknowledged: true });
  scheduleTask.mockReset().mockResolvedValue(true);
  handleTaskExtensionRejected.mockReset().mockResolvedValue(undefined);
  archiveBannedOwner.mockReset().mockResolvedValue(undefined);
  getMarketJobTimeout.mockReset().mockResolvedValue(3600);
  const nowSec = Math.floor(Date.now() / 1000);
  jobsGet.mockReset().mockResolvedValue({
    state: 1, // RUNNING
    market: "market-1",
    timeStart: nowSec - 3000, // worked 50m
    timeout: 3600, // 60m
    extensionRejected: false,
  });
  vi.mocked(VaultWorker).mockClear();
});

describe("runExtendTask", () => {
  it("bans a clawed-back owner instead of retrying the extend", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    jobsGet.mockResolvedValueOnce({ state: 1, market: "market-1", timeStart: nowSec - 3000, timeout: 3600, extensionRejected: false });
    reconcileUnits.mockImplementation(async ({ makeWorker, handlers }: {
      makeWorker: (c: number, s: number) => unknown;
      handlers: { onError: (u: number, e: string) => void };
    }) => {
      await makeWorker(1, 0);
      handlers.onError(0, "Insufficient credits. Available: $-5.00");
      return { confirmed: 0, errored: 1, aborted: false, retry: false };
    });
    const task = makeTask();

    const result = await runExtendTask(db, task, new AbortController().signal);

    expect(archiveBannedOwner).toHaveBeenCalledWith(db, "o");
    expect(result).toEqual({ outcome: "FAILED", successCount: 0 });
  });
  it("is judged again right before it signs, and signs nothing once no longer wanted", async () => {
    checkTaskWanted.mockResolvedValue(false);

    const result = await runExtendTask(db, makeTask({ inflight_retries: 2 }), new AbortController().signal);

    expect(checkTaskWanted).toHaveBeenCalled();
    expect(VaultWorker).not.toHaveBeenCalled();
    expect(result).toEqual({ outcome: "COMPLETED", successCount: 0 });
    expect(deploymentsUpdateOne).not.toHaveBeenCalled();
  });

  it("clamps extend seconds to worked + marketTimeout - currentTimeout and freezes it on the task", async () => {
    const task = makeTask();

    await runExtendTask(db, task, new AbortController().signal);

    // worked = 3000, marketTimeout = 3600, current = 3600 -> maxAllowedDelta = 3000
    expect(tasksUpdateOne).toHaveBeenCalledWith(
      { _id: task._id },
      { $set: { resolved_extend_seconds: 3000 } }
    );
    expect(VaultWorker).toHaveBeenCalledWith(
      "../tasks/task/extend/worker.js",
      expect.objectContaining({
        workerData: expect.objectContaining({ timeoutSeconds: 3000 }),
      })
    );
  });

  it("retries, with an event, when its signed extend expired before landing", async () => {
    // The default reconcile signs a unit that neither confirms nor errors: an expiry.
    const result = await runExtendTask(db, makeTask({ deployment: { timeout: undefined } }), new AbortController().signal);

    expect(VaultWorker).toHaveBeenCalled();
    expect(result.outcome).toBe("RETRY");
    expect(eventsInsertOne).toHaveBeenCalledWith(
      expect.objectContaining({ type: "JOB_EXTEND_ERROR", message: expect.stringContaining("expired") })
    );
  });

  it("completes without an expiry retry once its extend confirmed", async () => {
    reconcileUnits.mockImplementationOnce(async ({ makeWorker }: { makeWorker: (c: number, s: number) => unknown }) => {
      await makeWorker(1, 0);
      return { confirmed: 1, errored: 0, aborted: false, retry: false };
    });

    const result = await runExtendTask(db, makeTask(), new AbortController().signal);

    expect(result.outcome).toBe("COMPLETED");
    expect(eventsInsertOne).not.toHaveBeenCalled();
  });

  it("completes without signing when bounded deployment timeout is already met", async () => {
    const task = makeTask({ deployment: { strategy: DeploymentStrategy.SIMPLE, timeout: 60 } });

    const result = await runExtendTask(db, task, new AbortController().signal);

    expect(VaultWorker).not.toHaveBeenCalled();
    expect(result).toEqual({ outcome: "COMPLETED", successCount: 0 });
  });

  it("completes without signing when bounded timeout was reduced below on-chain timeout even if resolved_extend_seconds was frozen", async () => {
    const task = makeTask({
      resolved_extend_seconds: 1800,
      deployment: { strategy: DeploymentStrategy.SIMPLE, timeout: 60 },
    });

    const result = await runExtendTask(db, task, new AbortController().signal);

    expect(VaultWorker).not.toHaveBeenCalled();
    expect(result).toEqual({ outcome: "COMPLETED", successCount: 0 });
  });

  it("defers without signing when fired too early (worked + marketTimeout <= currentTimeout)", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    jobsGet.mockResolvedValue({
      state: 1,
      market: "market-1",
      timeStart: nowSec,
      timeout: 3600,
      extensionRejected: false,
    });
    const task = makeTask();

    const result = await runExtendTask(db, task, new AbortController().signal);

    expect(VaultWorker).not.toHaveBeenCalled();
    expect(scheduleTask).toHaveBeenCalledWith(
      db,
      TaskType.EXTEND,
      "dep-1",
      "RUNNING",
      expect.any(Date),
      { job: "job-1", idempotent: true }
    );
    expect(result).toEqual({ outcome: "COMPLETED", successCount: 0 });
  });

  it("triggers rejection handling and does not sign when job.extensionRejected is already true on-chain", async () => {
    jobsGet.mockResolvedValue({
      state: 1,
      market: "market-1",
      timeStart: Math.floor(Date.now() / 1000) - 3000,
      timeout: 3600,
      extensionRejected: true,
    });
    const task = makeTask();

    const result = await runExtendTask(db, task, new AbortController().signal);

    expect(VaultWorker).not.toHaveBeenCalled();
    expect(handleTaskExtensionRejected).toHaveBeenCalledWith(db, task);
    expect(result).toEqual({ outcome: "COMPLETED", successCount: 0 });
  });

  it("triggers rejection handling and stops retrying when extend fails with JobExtensionRejected", async () => {
    reconcileUnits.mockImplementation(async ({ makeWorker, handlers }: {
      makeWorker: (c: number, s: number) => unknown;
      handlers: { onError: (u: number, e: string) => void };
    }) => {
      await makeWorker(1, 0);
      handlers.onError(0, 'Transaction simulation failed: {"InstructionError":[0,{"Custom":6025}]}');
      return { confirmed: 0, errored: 1, aborted: false, retry: false };
    });
    const task = makeTask();

    const result = await runExtendTask(db, task, new AbortController().signal);

    expect(handleTaskExtensionRejected).toHaveBeenCalledWith(db, task);
    expect(result).toEqual({ outcome: "COMPLETED", successCount: 0 });
  });

  it("re-checks on-chain extensionRejected after an opaque API error and rotates instead of retrying", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    jobsGet
      .mockResolvedValueOnce({
        state: 1,
        market: "market-1",
        timeStart: nowSec - 3000,
        timeout: 3600,
        extensionRejected: false,
      })
      .mockResolvedValueOnce({
        state: 1,
        market: "market-1",
        timeStart: nowSec - 3000,
        timeout: 3600,
        extensionRejected: true,
      });
    reconcileUnits.mockImplementation(async ({ makeWorker, handlers }: {
      makeWorker: (c: number, s: number) => unknown;
      handlers: { onError: (u: number, e: string) => void };
    }) => {
      await makeWorker(1, 0);
      handlers.onError(0, "Client manager transaction failed");
      return { confirmed: 0, errored: 1, aborted: false, retry: false };
    });
    const task = makeTask();

    const result = await runExtendTask(db, task, new AbortController().signal);

    expect(handleTaskExtensionRejected).toHaveBeenCalledWith(db, task);
    expect(result).toEqual({ outcome: "COMPLETED", successCount: 0 });
  });

  it("bans a clawed-back owner even when the failed extend's job also reports extensionRejected", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    jobsGet
      .mockResolvedValueOnce({ state: 1, market: "market-1", timeStart: nowSec - 3000, timeout: 3600, extensionRejected: false })
      .mockResolvedValueOnce({ state: 1, market: "market-1", timeStart: nowSec - 3000, timeout: 3600, extensionRejected: true });
    reconcileUnits.mockImplementation(async ({ makeWorker, handlers }: {
      makeWorker: (c: number, s: number) => unknown;
      handlers: { onError: (u: number, e: string) => void };
    }) => {
      await makeWorker(1, 0);
      handlers.onError(0, "Insufficient credits. Available: $-5.00");
      return { confirmed: 0, errored: 1, aborted: false, retry: false };
    });
    const task = makeTask();

    const result = await runExtendTask(db, task, new AbortController().signal);

    expect(archiveBannedOwner).toHaveBeenCalledWith(db, "o");
    expect(handleTaskExtensionRejected).not.toHaveBeenCalled();
    expect(result).toEqual({ outcome: "FAILED", successCount: 0 });
  });

  it("does not rotate a job whose node rejects extensions once its bounded timeout is already met", async () => {
    jobsGet.mockResolvedValue({
      state: 1,
      market: "market-1",
      timeStart: Math.floor(Date.now() / 1000) - 3000,
      timeout: 7200,
      extensionRejected: true,
    });
    const task = makeTask({ deployment: { timeout: 120 } });

    const result = await runExtendTask(db, task, new AbortController().signal);

    expect(handleTaskExtensionRejected).not.toHaveBeenCalled();
    expect(result).toEqual({ outcome: "COMPLETED", successCount: 0 });
  });
});
