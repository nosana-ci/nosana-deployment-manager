import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { ObjectId } from "mongodb";

import { initStats } from "../../../stats/index.js";
import { TaskStatus, TaskType, TaskRunResult } from "../../../types/index.js";
import type * as Lock from "../lock/index.js";

const claimTasks = vi.fn();
const enrichClaimedTasks = vi.fn();
const runListTask = vi.fn();
const runStopTask = vi.fn();
const runExtendTask = vi.fn();
const acquireDeploymentLock = vi.fn();
const releaseDeploymentLock = vi.fn<typeof Lock.releaseDeploymentLock>(async () => {});

vi.mock("../claim/index.js", () => ({
  claimTasks: (...args: unknown[]) => claimTasks(...args),
  enrichClaimedTasks: (...args: unknown[]) => enrichClaimedTasks(...args),
}));
vi.mock("../../task/list/run.js", () => ({ runListTask: (...a: unknown[]) => runListTask(...a) }));
vi.mock("../../task/stop/run.js", () => ({ runStopTask: (...a: unknown[]) => runStopTask(...a) }));
vi.mock("../../task/extend/run.js", () => ({
  runExtendTask: (...a: unknown[]) => runExtendTask(...a),
}));
const checkTaskWanted = vi.fn();
vi.mock("../wanted/index.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  checkTaskWanted: (...a: unknown[]) => checkTaskWanted(...a),
}));
vi.mock("../lock/index.js", () => ({
  getDeploymentLocks: () => ({}),
  acquireDeploymentLock: (...a: unknown[]) => acquireDeploymentLock(...a),
  releaseDeploymentLock: (...a: Parameters<typeof releaseDeploymentLock>) => releaseDeploymentLock(...a),
}));
vi.mock("../../../repositories/index.js", () => ({
  getRepository: (name: string) => ({
    // Task deletes go through the repository (it releases deleted LISTs' reservations).
    delete: (...a: unknown[]) => deleteTasks(...a),
    collection:
      name === "deployments"
        ? { updateOne: (...a: unknown[]) => deploymentsUpdateOne(...a) }
        : {
            updateOne: (...a: unknown[]) => updateOne(...a),
          },
  }),
}));

import { startTaskCollectionListener, FETCH_INTERVAL_MS } from "./index.js";

let deleteTasks: ReturnType<typeof vi.fn>;
let updateOne: ReturnType<typeof vi.fn>;
let deploymentsUpdateOne: ReturnType<typeof vi.fn>;

// The consumer now reads its collections from the repository singleton (mocked
// above); `db` is passed through but unused, so a minimal stub suffices.
function createFakeDb() {
  return {} as unknown as Parameters<typeof startTaskCollectionListener>[0];
}

function baseTask(task: TaskType, attempts = 1) {
  return { _id: new ObjectId(), task, attempts, deploymentId: "dep-1", status: TaskStatus.PROCESSING };
}

const flush = async () => {
  await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(0);
};

describe("startTaskCollectionListener", () => {
  beforeEach(() => {
    initStats();
    vi.useFakeTimers();
    claimTasks.mockReset().mockResolvedValue([]);
    enrichClaimedTasks.mockReset().mockResolvedValue([]);
    runListTask.mockReset().mockResolvedValue({ outcome: "COMPLETED", successCount: 1 } as TaskRunResult);
    runStopTask.mockReset().mockResolvedValue({ outcome: "COMPLETED", successCount: 0 } as TaskRunResult);
    runExtendTask.mockReset().mockResolvedValue({ outcome: "COMPLETED", successCount: 1 } as TaskRunResult);
    acquireDeploymentLock.mockReset().mockResolvedValue(true);
    releaseDeploymentLock.mockReset().mockResolvedValue(undefined);
    checkTaskWanted.mockReset().mockResolvedValue(true);
    deleteTasks = vi.fn(async () => ({ acknowledged: true, deletedCount: 1 }));
    updateOne = vi.fn(async () => ({ acknowledged: true, matchedCount: 1 }));
    deploymentsUpdateOne = vi.fn(async () => ({ acknowledged: true }));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("claims, enriches and dispatches each task to its matching runner", async () => {
    const listTask = baseTask(TaskType.LIST);
    const stopTask = baseTask(TaskType.STOP);
    const extendTask = baseTask(TaskType.EXTEND);
    claimTasks.mockResolvedValueOnce([listTask, stopTask, extendTask]);
    enrichClaimedTasks.mockResolvedValueOnce([listTask, stopTask, extendTask]);

    const handle = startTaskCollectionListener(createFakeDb());
    await flush();

    expect(runListTask).toHaveBeenCalledOnce();
    expect(runStopTask).toHaveBeenCalledOnce();
    expect(runExtendTask).toHaveBeenCalledOnce();

    await handle.stop();
  });

  it("deletes a claimed task enrich left out (deployment or vault gone) instead of leaving it leased", async () => {
    const orphan = baseTask(TaskType.LIST);
    const task = baseTask(TaskType.STOP);
    claimTasks.mockResolvedValueOnce([orphan, task]);
    enrichClaimedTasks.mockResolvedValueOnce([task]);

    const handle = startTaskCollectionListener(createFakeDb());
    await flush();

    expect(deleteTasks).toHaveBeenCalledWith({ _id: orphan._id, claimed_by: expect.any(String) });
    expect(runListTask).not.toHaveBeenCalled();
    expect(runStopTask).toHaveBeenCalledOnce();

    await handle.stop();
  });

  it("deletes the task on terminal completion, fenced on the lease holder", async () => {
    const task = baseTask(TaskType.LIST);
    claimTasks.mockResolvedValueOnce([task]);
    enrichClaimedTasks.mockResolvedValueOnce([task]);

    const handle = startTaskCollectionListener(createFakeDb());
    await flush();

    expect(deleteTasks).toHaveBeenCalledWith(
      expect.objectContaining({ _id: task._id, claimed_by: expect.any(String) })
    );
    expect(releaseDeploymentLock).toHaveBeenCalled();

    await handle.stop();
  });

  it("leaves the task in place (no delete) when a run is aborted", async () => {
    const task = baseTask(TaskType.LIST);
    claimTasks.mockResolvedValueOnce([task]);
    enrichClaimedTasks.mockResolvedValueOnce([task]);
    runListTask.mockResolvedValueOnce({ outcome: "ABORTED", successCount: 0 });

    const handle = startTaskCollectionListener(createFakeDb());
    await flush();

    expect(deleteTasks).not.toHaveBeenCalled();
    expect(releaseDeploymentLock).toHaveBeenCalled();

    await handle.stop();
  });

  it("abandons a task that exceeds the crash-loop attempts cap", async () => {
    const task = baseTask(TaskType.LIST, 99);
    claimTasks.mockResolvedValueOnce([task]);

    const handle = startTaskCollectionListener(createFakeDb());
    await flush();

    expect(deleteTasks).toHaveBeenCalledWith({ _id: { $eq: task._id } });
    expect(deploymentsUpdateOne).toHaveBeenCalledWith(
      { id: task.deploymentId, status: { $ne: "ARCHIVED" } },
      { $set: { status: "ERROR" } }
    );
    expect(runListTask).not.toHaveBeenCalled();

    await handle.stop();
  });

  it.each([
    ["the crash-loop attempts cap", { attempts: 99 }],
    ["the in-flight retry cap", { inflight_retries: 99 }],
  ])("drops a task over %s that is no longer wanted, without flagging the deployment ERROR", async (_cap, over) => {
    const task = { ...baseTask(TaskType.LIST), ...over };
    claimTasks.mockResolvedValueOnce([task]);
    checkTaskWanted.mockResolvedValueOnce(false);

    const handle = startTaskCollectionListener(createFakeDb());
    await flush();

    expect(deleteTasks).toHaveBeenCalledWith({ _id: task._id, claimed_by: expect.any(String) });
    expect(deploymentsUpdateOne).not.toHaveBeenCalled();
    expect(runListTask).not.toHaveBeenCalled();

    await handle.stop();
  });

  it("drops a draining LIST at a cap without flagging ERROR: ERROR only means a wanted task failed", async () => {
    const task = {
      ...baseTask(TaskType.LIST),
      inflight_retries: 99,
      assign_posted_at: new Date(), // in flight: at dispatch it would drain, never be dropped
    };
    claimTasks.mockResolvedValueOnce([task]);
    checkTaskWanted.mockResolvedValueOnce(false);

    const handle = startTaskCollectionListener(createFakeDb());
    await flush();

    expect(deleteTasks).toHaveBeenCalledWith({ _id: task._id, claimed_by: expect.any(String) });
    expect(deploymentsUpdateOne).not.toHaveBeenCalled();

    await handle.stop();
  });

  it("reschedules an in-flight RETRY without deleting, and undoes the crash attempt", async () => {
    const task = baseTask(TaskType.LIST);
    claimTasks.mockResolvedValueOnce([task]);
    enrichClaimedTasks.mockResolvedValueOnce([task]);
    runListTask.mockResolvedValueOnce({ outcome: "RETRY", successCount: 0, retryAfterMs: 7000 });

    const handle = startTaskCollectionListener(createFakeDb());
    await flush();

    expect(deleteTasks).not.toHaveBeenCalled(); // not terminal — comes back
    expect(updateOne).toHaveBeenCalledWith(
      { _id: task._id, claimed_by: expect.any(String) },
      expect.objectContaining({
        $set: expect.objectContaining({ status: TaskStatus.PENDING }),
        $inc: { attempts: -1, inflight_retries: 1 }, // legitimate wait, not a crash
      })
    );
    expect(releaseDeploymentLock).toHaveBeenCalled();

    await handle.stop();
  });

  it("parks a LIST waiting on a reservation request until renewal, without counting a retry", async () => {
    const task = baseTask(TaskType.LIST);
    claimTasks.mockResolvedValueOnce([task]);
    enrichClaimedTasks.mockResolvedValueOnce([task]);
    runListTask.mockResolvedValueOnce({ outcome: "PARKED", successCount: 0 });
    updateOne.mockResolvedValue({ acknowledged: true, matchedCount: 1 });

    const handle = startTaskCollectionListener(createFakeDb());
    await flush();

    expect(deleteTasks).not.toHaveBeenCalled(); // not terminal — comes back to renew
    expect(updateOne).toHaveBeenCalledWith(
      { _id: task._id, claimed_by: expect.any(String), reservation_request: { $exists: true } },
      expect.objectContaining({
        $set: { status: TaskStatus.PENDING, due_at: new Date(Date.now() + 840_000) }, // reservation_renew_ms
        $inc: { attempts: -1 }, // no inflight_retries: waiting for capacity never reaches the cap
      })
    );
    expect(deploymentsUpdateOne).not.toHaveBeenCalled(); // the deployment is left RUNNING
    expect(releaseDeploymentLock).toHaveBeenCalled();

    await handle.stop();
  });

  it("abandons a task that exceeds the in-flight retry cap (distinct from the crash cap)", async () => {
    const task = { ...baseTask(TaskType.LIST), inflight_retries: 99 };
    claimTasks.mockResolvedValueOnce([task]);

    const handle = startTaskCollectionListener(createFakeDb());
    await flush();

    expect(deleteTasks).toHaveBeenCalledWith({ _id: { $eq: task._id } });
    expect(deploymentsUpdateOne).toHaveBeenCalledWith(
      { id: task.deploymentId, status: { $ne: "ARCHIVED" } },
      { $set: { status: "ERROR" } }
    );
    expect(runListTask).not.toHaveBeenCalled();

    await handle.stop();
  });

  it("returns a task to PENDING when the deployment lock is contended", async () => {
    const task = baseTask(TaskType.LIST);
    claimTasks.mockResolvedValueOnce([task]);
    enrichClaimedTasks.mockResolvedValueOnce([task]);
    acquireDeploymentLock.mockResolvedValueOnce(false);

    const handle = startTaskCollectionListener(createFakeDb());
    await flush();

    expect(runListTask).not.toHaveBeenCalled();
    expect(updateOne).toHaveBeenCalledWith(
      { _id: { $eq: task._id } },
      expect.objectContaining({
        $set: expect.objectContaining({ status: TaskStatus.PENDING }),
        $unset: expect.objectContaining({ claimed_by: "" }),
      })
    );

    await handle.stop();
  });

  it("counts the attempt with a post-lock increment before dispatch", async () => {
    const task = baseTask(TaskType.LIST);
    claimTasks.mockResolvedValueOnce([task]);
    enrichClaimedTasks.mockResolvedValueOnce([task]);

    const handle = startTaskCollectionListener(createFakeDb());
    await flush();

    expect(updateOne).toHaveBeenCalledWith(
      { _id: task._id, claimed_by: expect.any(String) },
      { $inc: { attempts: 1 } }
    );
    expect(runListTask).toHaveBeenCalledOnce();

    await handle.stop();
  });

  it("does not dispatch a task whose claim fence fails (deleted or reclaimed since)", async () => {
    const task = baseTask(TaskType.LIST);
    claimTasks.mockResolvedValueOnce([task]);
    enrichClaimedTasks.mockResolvedValueOnce([task]);
    updateOne.mockResolvedValueOnce({ acknowledged: true, matchedCount: 0 });

    const handle = startTaskCollectionListener(createFakeDb());
    await flush();

    expect(runListTask).not.toHaveBeenCalled();
    expect(deleteTasks).not.toHaveBeenCalled();
    expect(releaseDeploymentLock).toHaveBeenCalledWith({}, task.deploymentId, expect.any(String));

    await handle.stop();
  });

  it("drops a task that is no longer wanted, once the lock is held, without flagging the deployment", async () => {
    const task = baseTask(TaskType.LIST);
    claimTasks.mockResolvedValueOnce([task]);
    enrichClaimedTasks.mockResolvedValueOnce([task]);
    checkTaskWanted.mockResolvedValueOnce(false);

    const handle = startTaskCollectionListener(createFakeDb());
    await flush();

    expect(acquireDeploymentLock).toHaveBeenCalled();
    expect(checkTaskWanted).toHaveBeenCalledWith(task);
    expect(runListTask).not.toHaveBeenCalled();
    expect(deleteTasks).toHaveBeenCalledWith({ _id: task._id, claimed_by: expect.any(String) });
    expect(deploymentsUpdateOne).not.toHaveBeenCalled();
    expect(releaseDeploymentLock).toHaveBeenCalled();

    await handle.stop();
  });

  it.each([
    ["a signed transaction", { transactions: [{ unit: 0, signature: "s", lastValidBlockHeight: 1, status: "SIGNED", blob: "b" }] }],
    ["a posted API batch", { assign_posted_at: new Date() }],
  ])("runs an unwanted LIST holding %s, to drain it", async (_label, inFlight) => {
    const task = { ...baseTask(TaskType.LIST), ...inFlight };
    claimTasks.mockResolvedValueOnce([task]);
    enrichClaimedTasks.mockResolvedValueOnce([task]);
    checkTaskWanted.mockResolvedValue(false);

    const handle = startTaskCollectionListener(createFakeDb());
    await flush();

    expect(runListTask).toHaveBeenCalledOnce();

    await handle.stop();
  });

  it("clears the polling interval on stop()", async () => {
    const handle = startTaskCollectionListener(createFakeDb());
    await flush();
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    await handle.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stops fetching once stopped", async () => {
    const handle = startTaskCollectionListener(createFakeDb());
    await flush();
    await handle.stop();
    claimTasks.mockClear();
    await vi.advanceTimersByTimeAsync(FETCH_INTERVAL_MS * 2);
    expect(claimTasks).not.toHaveBeenCalled();
  });
});
