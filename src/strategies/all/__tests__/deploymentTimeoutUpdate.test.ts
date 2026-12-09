import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Db } from "mongodb";

const scheduleTask = vi.fn();
vi.mock("../../../tasks/scheduleTask.js", () => ({
  scheduleTask: (...a: unknown[]) => scheduleTask(...a),
}));

const jobsFindAll = vi.fn();
const jobsCount = vi.fn();
const tasksFindOne = vi.fn();
const tasksDelete = vi.fn();
const tasksUpdateOne = vi.fn();
vi.mock("../../../repositories/index.js", () => ({
  JobsRepository: {
    findAll: (...a: unknown[]) => jobsFindAll(...a),
    count: (...a: unknown[]) => jobsCount(...a),
  },
  TasksRepository: {
    findOne: (...a: unknown[]) => tasksFindOne(...a),
    delete: (...a: unknown[]) => tasksDelete(...a),
    collection: { updateOne: (...a: unknown[]) => tasksUpdateOne(...a) },
  },
}));

const jobsGet = vi.fn();
const getMarketJobTimeout = vi.fn();
vi.mock("../../../kit/index.js", () => ({
  getKit: () => ({ jobs: { get: (...a: unknown[]) => jobsGet(...a) } }),
}));
vi.mock("../../../kit/marketTimeout.js", () => ({
  getMarketJobTimeout: (...a: unknown[]) => getMarketJobTimeout(...a),
}));
vi.mock("@nosana/kit", () => ({
  address: (a: string) => a,
  JobState: { QUEUED: 0, RUNNING: 1, COMPLETED: 2, STOPPED: 3 },
}));

import { deploymentTimeoutUpdate } from "../deploymentTimeoutUpdate.js";
import {
  DeploymentDocumentFields,
  DeploymentStatus,
  DeploymentStrategy,
  TaskStatus,
  TaskType,
} from "../../../types/index.js";
import { OnEvent } from "../../../client/listener/types.js";

const [eventType, handler, options] = deploymentTimeoutUpdate;
const db = {} as Db;
const TIME_START = 1_700_000_000;

const makeDeployment = (over: Record<string, unknown> = {}) =>
  ({
    id: "dep-1",
    status: DeploymentStatus.RUNNING,
    strategy: DeploymentStrategy.INFINITE,
    timeout: 180,
    rotation_time: 20,
    replicas: 1,
    active_revision: 1,
    ...over,
  }) as never;

const runningJob = (over: Record<string, unknown> = {}) => ({ job: "j1", revision: 1, time_start: TIME_START, ...over });

const onchainJob = (timeoutSeconds: number, over: Record<string, unknown> = {}) => ({
  state: 1,
  market: "m-1",
  timeStart: TIME_START,
  timeout: timeoutSeconds,
  extensionRejected: false,
  ...over,
});

/** Make the pending task of `type` exist (matched by the reconcile's update) or not. */
function pendingTasks(existing: { extend?: boolean; rotation?: boolean }) {
  tasksUpdateOne.mockImplementation(async (filter: { task: TaskType }) => ({
    matchedCount: (filter.task === TaskType.EXTEND ? existing.extend : existing.rotation) ? 1 : 0,
  }));
}

const rotationScheduled = () => scheduleTask.mock.calls.filter((call) => call[1] === TaskType.LIST);
const extendScheduled = () => scheduleTask.mock.calls.filter((call) => call[1] === TaskType.EXTEND);

beforeEach(() => {
  scheduleTask.mockReset().mockResolvedValue(true);
  jobsFindAll.mockReset().mockResolvedValue([runningJob()]);
  jobsCount.mockReset().mockResolvedValue(1);
  tasksFindOne.mockReset().mockResolvedValue(null);
  tasksDelete.mockReset().mockResolvedValue({ deletedCount: 0 });
  pendingTasks({});
  jobsGet.mockReset().mockResolvedValue(onchainJob(3600));
  getMarketJobTimeout.mockReset().mockResolvedValue(3600);
});

describe("deploymentTimeoutUpdate — configuration", () => {
  it("is an UPDATE listener keyed on the TIMEOUT field for RUNNING deployments", () => {
    expect(eventType).toBe(OnEvent.UPDATE);
    expect(options?.fields).toEqual([DeploymentDocumentFields.TIMEOUT]);
    expect(options?.filters).toEqual({
      status: { $eq: DeploymentStatus.RUNNING },
    });
  });
});

describe("deploymentTimeoutUpdate — extend chain", () => {
  it("schedules a standard EXTEND when the timeout increases past market max", async () => {
    await handler(makeDeployment({ timeout: 180 }), db);

    // TIME_START + 3600 - 1200 (20m INFINITE buffer)
    expect(extendScheduled()).toEqual([
      [db, TaskType.EXTEND, "dep-1", DeploymentStatus.RUNNING, new Date((TIME_START + 2400) * 1000), { job: "j1", idempotent: true }],
    ]);
  });

  it("moves an existing pending EXTEND rather than scheduling another", async () => {
    pendingTasks({ extend: true });

    await handler(makeDeployment({ timeout: 180 }), db);

    expect(tasksUpdateOne).toHaveBeenCalledWith(
      { deploymentId: "dep-1", job: "j1", task: TaskType.EXTEND, status: TaskStatus.PENDING, tx: null },
      { $set: { due_at: new Date((TIME_START + 2400) * 1000) } }
    );
    expect(extendScheduled()).toEqual([]);
  });

  it("deletes pending EXTEND when a bounded timeout is already met or exceeded on-chain", async () => {
    jobsGet.mockResolvedValueOnce(onchainJob(7200));

    await handler(makeDeployment({ strategy: DeploymentStrategy.SIMPLE, timeout: 90 }), db);

    expect(scheduleTask).not.toHaveBeenCalled();
    expect(tasksDelete).toHaveBeenCalledWith({
      deploymentId: "dep-1",
      job: "j1",
      task: TaskType.EXTEND,
      status: TaskStatus.PENDING,
    });
  });

  it("schedules a short re-check EXTEND when the job's chain state can't be read", async () => {
    jobsGet.mockRejectedValueOnce(new Error("rpc down"));
    const before = Date.now();

    await handler(makeDeployment({ strategy: DeploymentStrategy.SIMPLE }), db);

    const [call] = extendScheduled();
    expect((call[4] as Date).getTime()).toBeGreaterThanOrEqual(before + 60_000);
  });
});

describe("deploymentTimeoutUpdate — INFINITE rotation", () => {
  it("moves the pending rotation LIST to `rotation_time` before the new timeout", async () => {
    pendingTasks({ rotation: true });

    await handler(makeDeployment({ timeout: 180 }), db);

    expect(tasksUpdateOne).toHaveBeenCalledWith(
      {
        deploymentId: "dep-1",
        job: "j1",
        task: TaskType.LIST,
        status: TaskStatus.PENDING,
        tx: null,
        handoff_of: { $exists: false },
      },
      { $set: { due_at: new Date((TIME_START + (180 - 20) * 60) * 1000) } }
    );
    expect(rotationScheduled()).toEqual([]);
  });

  it("keeps a lowered timeout's rotation at the end of the lifetime already paid for", async () => {
    jobsGet.mockResolvedValueOnce(onchainJob(600 * 60));
    pendingTasks({ rotation: true });

    await handler(makeDeployment({ timeout: 120 }), db);

    expect(tasksUpdateOne).toHaveBeenCalledWith(
      expect.objectContaining({ task: TaskType.LIST }),
      { $set: { due_at: new Date((TIME_START + (600 - 20) * 60) * 1000) } }
    );
  });

  it("schedules a rotation LIST when the job has none (switching from extend-forever)", async () => {
    await handler(makeDeployment({ timeout: 180 }), db);

    expect(rotationScheduled()).toEqual([
      [
        db,
        TaskType.LIST,
        "dep-1",
        DeploymentStatus.RUNNING,
        new Date((TIME_START + (180 - 20) * 60) * 1000),
        { job: "j1", limit: 1, idempotent: true },
      ],
    ]);
  });

  it("still schedules the rotation from the job's stored start when its chain state can't be read", async () => {
    jobsGet.mockRejectedValueOnce(new Error("rpc down"));

    await handler(makeDeployment({ timeout: 180 }), db);

    expect(rotationScheduled()[0][4]).toEqual(new Date((TIME_START + (180 - 20) * 60) * 1000));
  });

  it("does not schedule a second rotation while the job's LIST is running", async () => {
    tasksFindOne.mockResolvedValueOnce({ _id: "rot-1", status: TaskStatus.PROCESSING });

    await handler(makeDeployment({ timeout: 180 }), db);

    expect(rotationScheduled()).toEqual([]);
  });

  it("does not schedule a second rotation once the replacement is up and awaiting the overcount STOP", async () => {
    jobsCount.mockResolvedValueOnce(2);

    await handler(makeDeployment({ timeout: 180, replicas: 1 }), db);

    expect(rotationScheduled()).toEqual([]);
  });

  it("drops the pending rotation LIST and schedules EXTEND when timeout is unset", async () => {
    await handler(makeDeployment({ timeout: undefined }), db);

    expect(extendScheduled()).toHaveLength(1);
    expect(tasksDelete).toHaveBeenCalledWith({
      deploymentId: "dep-1",
      job: "j1",
      task: TaskType.LIST,
      status: TaskStatus.PENDING,
      tx: null,
    });
  });

  it("leaves a job whose node rejected extensions to rejection handling", async () => {
    jobsFindAll.mockResolvedValueOnce([runningJob({ extension_rejected: true })]);
    jobsGet.mockResolvedValueOnce(onchainJob(3600, { extensionRejected: true }));

    await handler(makeDeployment({ timeout: undefined }), db);

    expect(scheduleTask).not.toHaveBeenCalled();
    expect(tasksDelete).not.toHaveBeenCalled();
  });
});
