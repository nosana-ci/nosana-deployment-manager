import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Db } from "mongodb";

import { DeploymentStatus, JobState, TaskType, type JobsDocument } from "../../../types/index.js";

const findDeployment = vi.fn();
const scheduleTask = vi.fn();

vi.mock("../../utils/shared.js", () => ({
  findDeployment: (...a: unknown[]) => findDeployment(...a),
}));
vi.mock("../../../tasks/scheduleTask.js", () => ({
  scheduleTask: (...a: unknown[]) => scheduleTask(...a),
}));

import { jobRunningVolumesSync } from "../jobRunningVolumesSync.js";

const countDocuments = vi.fn();
const db = {
  collection: vi.fn(() => ({ countDocuments })),
} as unknown as Db;

const [, handler] = jobRunningVolumesSync;

describe("jobRunningVolumesSync", () => {
  beforeEach(() => {
    findDeployment.mockReset().mockResolvedValue({ id: "dep-1", status: DeploymentStatus.RUNNING });
    scheduleTask.mockReset().mockResolvedValue(true);
    countDocuments.mockReset().mockResolvedValue(1);
  });

  it("schedules an idempotent SYNC_VOLUMES task when a job starts running on a deployment with attached volumes", async () => {
    await handler({ deployment: "dep-1", job: "job-1", state: JobState.RUNNING } as JobsDocument, db);

    expect(countDocuments).toHaveBeenCalledWith({ deployment: "dep-1" });
    expect(scheduleTask).toHaveBeenCalledWith(
      db,
      TaskType.SYNC_VOLUMES,
      "dep-1",
      DeploymentStatus.RUNNING,
      expect.any(Date),
      { job: "job-1", idempotent: true }
    );
  });

  it("does nothing when the deployment has no hot-attached volumes", async () => {
    countDocuments.mockResolvedValue(0);

    await handler({ deployment: "dep-1", job: "job-1", state: JobState.RUNNING } as JobsDocument, db);

    expect(scheduleTask).not.toHaveBeenCalled();
  });

  it("does nothing when the deployment is not in a running status", async () => {
    findDeployment.mockResolvedValue({ id: "dep-1", status: DeploymentStatus.STOPPED });

    await handler({ deployment: "dep-1", job: "job-1", state: JobState.RUNNING } as JobsDocument, db);

    expect(countDocuments).not.toHaveBeenCalled();
    expect(scheduleTask).not.toHaveBeenCalled();
  });
});
