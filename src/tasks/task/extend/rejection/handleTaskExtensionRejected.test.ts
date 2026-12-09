import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Db } from "mongodb";

import type { OutstandingTasksDocument } from "../../../../types/index.js";

const handleExtensionRejected = vi.fn();

vi.mock("./handleExtensionRejected.js", () => ({
  handleExtensionRejected: (...a: unknown[]) => handleExtensionRejected(...a),
}));

import { handleTaskExtensionRejected } from "./handleTaskExtensionRejected.js";

const db = {} as Db;
const deployment = { id: "dep-1", active_revision: 2 };

beforeEach(() => {
  handleExtensionRejected.mockReset().mockResolvedValue(undefined);
});

describe("handleTaskExtensionRejected", () => {
  it("hands over the task's job", async () => {
    const task = { job: "job-1", jobs: [], deployment } as unknown as OutstandingTasksDocument;

    await handleTaskExtensionRejected(db, task);

    expect(handleExtensionRejected).toHaveBeenCalledWith(db, deployment, "job-1");
  });

  it("does nothing for a task without a job", async () => {
    const task = { jobs: [], deployment } as unknown as OutstandingTasksDocument;

    await handleTaskExtensionRejected(db, task);

    expect(handleExtensionRejected).not.toHaveBeenCalled();
  });
});
