import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Db } from "mongodb";

import { DeploymentStatus, DeploymentStrategy, TaskStatus, TaskType } from "../../../../types/index.js";

const jobsUpdateOne = vi.fn();
const tasksDelete = vi.fn();
const tasksFindOne = vi.fn();
const tasksUpdateOne = vi.fn();
const eventsCreate = vi.fn();
const scheduleTask = vi.fn();

vi.mock("../../../../repositories/index.js", () => ({
  JobsRepository: { collection: { updateOne: (...a: unknown[]) => jobsUpdateOne(...a) } },
  TasksRepository: {
    delete: (...a: unknown[]) => tasksDelete(...a),
    findOne: (...a: unknown[]) => tasksFindOne(...a),
    collection: { updateOne: (...a: unknown[]) => tasksUpdateOne(...a) },
  },
  EventsRepository: { create: (...a: unknown[]) => eventsCreate(...a) },
}));
vi.mock("../../../scheduleTask.js", () => ({
  scheduleTask: (...a: unknown[]) => scheduleTask(...a),
}));

import {
  handleExtensionRejected,
  isExtensionRejectedError,
} from "./handleExtensionRejected.js";

const db = {} as Db;

const infiniteDeployment = {
  id: "dep-1",
  status: DeploymentStatus.RUNNING,
  strategy: DeploymentStrategy.INFINITE,
  active_revision: 1,
  run: 1,
};

beforeEach(() => {
  jobsUpdateOne.mockReset().mockResolvedValue({ modifiedCount: 1 });
  tasksDelete.mockReset().mockResolvedValue({ deletedCount: 1 });
  tasksFindOne.mockReset().mockResolvedValue(null);
  tasksUpdateOne.mockReset().mockResolvedValue({ modifiedCount: 1 });
  eventsCreate.mockReset().mockResolvedValue({});
  scheduleTask.mockReset().mockResolvedValue(true);
});

describe("error classifiers", () => {
  it("recognises JobExtensionRejected errors", () => {
    expect(isExtensionRejectedError('Transaction simulation failed: {"InstructionError":[0,{"Custom":6025}]}')).toBe(true);
    expect(isExtensionRejectedError("Error Code: JobExtensionRejected. Error Number: 6025")).toBe(true);
    expect(isExtensionRejectedError("custom program error: 0x1789")).toBe(true);
    expect(isExtensionRejectedError("The node rejected further extensions of this job.")).toBe(true);
    expect(isExtensionRejectedError("InsufficientFundsForRent")).toBe(false);
  });
});

describe("handleExtensionRejected", () => {
  it("marks job rejected, cancels pending extends, schedules immediate rotation LIST, and logs event for INFINITE", async () => {
    await handleExtensionRejected(db, infiniteDeployment, "job-1");

    expect(jobsUpdateOne).toHaveBeenCalledWith(
      { job: "job-1", extension_rejected: { $ne: true } },
      { $set: { extension_rejected: true, updated_at: expect.any(Date) } }
    );
    expect(tasksDelete).toHaveBeenCalledWith({
      deploymentId: "dep-1",
      task: TaskType.EXTEND,
      job: "job-1",
      status: TaskStatus.PENDING,
    });
    expect(scheduleTask).toHaveBeenCalledWith(
      db,
      TaskType.LIST,
      "dep-1",
      DeploymentStatus.RUNNING,
      expect.any(Date),
      { job: "job-1", limit: 1, idempotent: true }
    );
    expect(eventsCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        deploymentId: "dep-1",
        type: "JOB_EXTENSION_REJECTED",
      })
    );
  });

  it("expedites an existing future rotation LIST to now instead of scheduling a duplicate", async () => {
    tasksFindOne.mockResolvedValueOnce({
      _id: "rot-1",
      task: TaskType.LIST,
      status: TaskStatus.PENDING,
      active_revision: 1,
      run: 1,
      due_at: new Date(Date.now() + 600_000),
    });

    await handleExtensionRejected(db, infiniteDeployment, "job-1");

    expect(tasksUpdateOne).toHaveBeenCalledWith(
      { _id: "rot-1", status: TaskStatus.PENDING, due_at: { $gt: expect.any(Date) } },
      { $set: { due_at: expect.any(Date) } }
    );
    expect(scheduleTask).not.toHaveBeenCalled();
  });

  it("does not schedule rotation for non-INFINITE strategies", async () => {
    await handleExtensionRejected(
      db,
      { ...infiniteDeployment, strategy: DeploymentStrategy.SIMPLE },
      "job-1"
    );

    expect(scheduleTask).not.toHaveBeenCalled();
    expect(eventsCreate).toHaveBeenCalledOnce();
  });

  it("rotates a job of an older revision too: a revision change updates it rather than replacing it", async () => {
    await handleExtensionRejected(db, { ...infiniteDeployment, active_revision: 2 }, "job-1");

    expect(scheduleTask).toHaveBeenCalledWith(
      db,
      TaskType.LIST,
      "dep-1",
      DeploymentStatus.RUNNING,
      expect.any(Date),
      { job: "job-1", limit: 1, idempotent: true }
    );
  });

  it("is idempotent when re-invoked after state already changed (no duplicate event)", async () => {
    jobsUpdateOne.mockResolvedValueOnce({ modifiedCount: 0 });
    tasksDelete.mockResolvedValueOnce({ deletedCount: 0 });
    scheduleTask.mockResolvedValueOnce(false);

    await handleExtensionRejected(db, infiniteDeployment, "job-1");

    expect(eventsCreate).not.toHaveBeenCalled();
  });
});
