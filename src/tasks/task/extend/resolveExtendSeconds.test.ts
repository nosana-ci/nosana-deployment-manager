import { describe, it, expect, vi, beforeEach } from "vitest";
import { ObjectId } from "mongodb";

import { DeploymentStrategy } from "../../../types/index.js";
import type { OutstandingTasksDocument, TasksCollection } from "../../../types/index.js";

const jobsGet = vi.fn();
const getMarketJobTimeout = vi.fn();
const tasksUpdateOne = vi.fn();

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

import { resolveExtendSeconds } from "./resolveExtendSeconds.js";

const tasks = { updateOne: (...a: unknown[]) => tasksUpdateOne(...a) } as unknown as TasksCollection;
const task = (over: Record<string, unknown> = {}) =>
  ({
    _id: new ObjectId(),
    job: "job-1",
    deployment: { strategy: DeploymentStrategy.SIMPLE, timeout: 600 },
    ...over,
  }) as unknown as OutstandingTasksDocument;
const nowSeconds = () => Math.floor(Date.now() / 1000);

beforeEach(() => {
  // Running for 50 of its 60 paid minutes, so an extension is allowed now.
  jobsGet.mockReset().mockResolvedValue({
    state: 1,
    market: "m-1",
    timeStart: nowSeconds() - 3000,
    timeout: 3600,
    extensionRejected: false,
  });
  getMarketJobTimeout.mockReset().mockResolvedValue(3600);
  tasksUpdateOne.mockReset().mockResolvedValue({});
});

describe("resolveExtendSeconds", () => {
  it("computes a delta and freezes it on the task", async () => {
    const resolved = await resolveExtendSeconds(task(), tasks);

    expect(resolved).toMatchObject({ kind: "extend" });
    const seconds = resolved.kind === "extend" ? resolved.seconds : 0;
    expect(seconds).toBeGreaterThan(0);
    expect(tasksUpdateOne).toHaveBeenCalledWith(expect.anything(), {
      $set: { resolved_extend_seconds: seconds },
    });
  });

  it("reuses a frozen delta so a reclaim signs the same payload", async () => {
    expect(await resolveExtendSeconds(task({ resolved_extend_seconds: 1234 }), tasks)).toEqual({
      kind: "extend",
      seconds: 1234,
    });
    expect(getMarketJobTimeout).not.toHaveBeenCalled();
    expect(tasksUpdateOne).not.toHaveBeenCalled();
  });

  it("ignores a frozen delta once the job's target is met", async () => {
    jobsGet.mockResolvedValueOnce({ state: 1, market: "m-1", timeStart: 0, timeout: 36_000 });

    expect(await resolveExtendSeconds(task({ resolved_extend_seconds: 1234 }), tasks)).toEqual({ kind: "done" });
  });

  it("defers a job that is still queued", async () => {
    jobsGet.mockResolvedValueOnce({ state: 0, market: "m-1", timeStart: 0, timeout: 3600 });

    expect(await resolveExtendSeconds(task(), tasks)).toMatchObject({ kind: "defer" });
  });

  it("reports a chain read failure as an error", async () => {
    jobsGet.mockRejectedValueOnce(new Error("rpc down"));

    expect(await resolveExtendSeconds(task(), tasks)).toMatchObject({ kind: "error" });
  });
});
