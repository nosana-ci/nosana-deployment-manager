import { describe, it, expect, vi } from "vitest";

import { onListConfirmed } from "./onListConfirmed.js";
import {
  EventsCollection,
  JobsCollection,
  OutstandingTasksDocument,
} from "../../../../types/index.js";

const task = {
  deploymentId: "dep-1",
  deployment: { market: "mkt-1", active_revision: 2 },
} as unknown as OutstandingTasksDocument;

function fakes(upsertedCount: number) {
  const updateOne = vi.fn<(filter: object, update: object, options?: object) => Promise<object>>(async () => ({
    acknowledged: true,
    upsertedCount,
    matchedCount: 1,
  }));
  const insertOne = vi.fn<(event: object) => Promise<object>>(async () => ({ acknowledged: true }));
  return {
    jobs: { updateOne } as unknown as JobsCollection,
    events: { insertOne } as unknown as EventsCollection,
    updateOne,
    insertOne,
  };
}

describe("onListConfirmed", () => {
  it("upserts the job and emits the event when the job is newly inserted", async () => {
    const { jobs, events, updateOne, insertOne } = fakes(1);

    await onListConfirmed(jobs, events, task, "sig-1", "job-1");

    expect(updateOne).toHaveBeenCalledOnce();
    expect(insertOne).toHaveBeenCalledOnce();
    expect(insertOne.mock.calls[0][0]).toMatchObject({ type: "JOB_LIST_CONFIRMED", tx: "sig-1" });
  });

  it("records an assigned job's reserved node and its own market", async () => {
    const { jobs, events, updateOne } = fakes(1);

    await onListConfirmed(jobs, events, task, "sig-1", "job-1", { node: "node-1", market: "mkt-reserved" });

    expect(updateOne.mock.calls[0]).toEqual([
      { job: "job-1" },
      expect.objectContaining({
        $setOnInsert: expect.objectContaining({ job: "job-1", market: "mkt-reserved", node: "node-1" }),
      }),
      { upsert: true },
    ]);
  });

  it("a listed job (no reservation) sits in the deployment's market with no node yet", async () => {
    const { jobs, events, updateOne } = fakes(1);

    await onListConfirmed(jobs, events, task, "sig-1", "job-1");

    expect(updateOne.mock.calls[0][1]).toMatchObject({ $setOnInsert: { market: "mkt-1", node: null } });
  });

  it("labels the job with the revision the task lists, not the deployment's current one", async () => {
    const { jobs, events, updateOne } = fakes(1);

    await onListConfirmed(jobs, events, { ...task, active_revision: 1 } as OutstandingTasksDocument, "sig-1", "job-1");

    expect(updateOne.mock.calls[0][1]).toMatchObject({ $setOnInsert: { revision: 1 } });
  });

  it("does NOT emit a duplicate event on an idempotent replay (job already recorded)", async () => {
    const { jobs, events, updateOne, insertOne } = fakes(0);

    await onListConfirmed(jobs, events, task, "sig-1", "job-1");

    expect(updateOne).toHaveBeenCalledOnce(); // upsert still attempted (idempotent no-op)
    expect(insertOne).not.toHaveBeenCalled(); // but no second JOB_LIST_CONFIRMED
  });
});
