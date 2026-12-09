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

import { jobRunningOutdatedRevisionUpdate } from "../jobRunningOutdatedRevisionUpdate.js";

const [, handler, options] = jobRunningOutdatedRevisionUpdate;
const db = {} as Db;
const jobDoc = (revision: number) => ({ deployment: "dep-1", job: "job-1", state: JobState.RUNNING, revision }) as JobsDocument;

beforeEach(() => {
  findDeployment.mockReset().mockResolvedValue({ id: "dep-1", status: DeploymentStatus.RUNNING, active_revision: 2 });
  scheduleTask.mockReset().mockResolvedValue(true);
});

describe("jobRunningOutdatedRevisionUpdate", () => {
  it("updates a job that starts running on an older revision, through the change's idempotent UPDATE", async () => {
    await handler(jobDoc(1), db);

    expect(scheduleTask).toHaveBeenCalledWith(db, TaskType.UPDATE, "dep-1", DeploymentStatus.RUNNING, expect.any(Date), {
      reason: "revision",
      idempotent: true,
    });
    expect(options).toEqual({ fields: ["state"], filters: { state: { $eq: JobState.RUNNING } } });
  });

  it("leaves a job of the active revision alone", async () => {
    await handler(jobDoc(2), db);

    expect(scheduleTask).not.toHaveBeenCalled();
  });

  it("leaves a deployment that is not running alone", async () => {
    findDeployment.mockResolvedValue({ id: "dep-1", status: DeploymentStatus.STOPPING, active_revision: 2 });

    await handler(jobDoc(1), db);

    expect(scheduleTask).not.toHaveBeenCalled();
  });
});
