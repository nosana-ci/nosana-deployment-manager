import { describe, it, expect, vi } from "vitest";
import { Collection, ObjectId } from "mongodb";

import { UnitOutcome } from "../transactions/index.js";
import { applyOutcome, markRecord, tally } from "./unit.js";
import type { UnitContext } from "./types.js";
import { TaskDocument } from "../../../types/index.js";

function fakeCtx() {
  const updateOne = vi.fn(async () => ({ acknowledged: true }));
  const onConfirmed = vi.fn(async () => {});
  const onError = vi.fn(async () => {});
  const ctx: UnitContext = {
    tasks: { updateOne } as unknown as Collection<TaskDocument>,
    taskId: new ObjectId(),
    handlers: { onConfirmed, onError },
    signal: new AbortController().signal,
  };
  return { ctx, updateOne, onConfirmed, onError };
}

const record = (overrides = {}) => ({
  unit: 0,
  signature: "",
  lastValidBlockHeight: 200,
  status: "SIGNED" as const,
  ...overrides,
});

describe("tally", () => {
  it("counts confirmed and errored outcomes and ignores expired", () => {
    const outcomes: UnitOutcome[] = [
      { result: "CONFIRMED", signature: "a" },
      { result: "CONFIRMED", signature: "b" },
      { result: "ERROR", error: "x" },
      { result: "EXPIRED" },
    ];
    expect(tally(outcomes, false)).toEqual({ confirmed: 2, errored: 1, aborted: false, retry: false });
  });

  it("counts JOBS, not units: a bulked outcome adds its jobCount", () => {
    const outcomes: UnitOutcome[] = [
      { result: "CONFIRMED", signature: "a", jobCount: 7 }, // one bulked tx, 7 jobs
      { result: "CONFIRMED", signature: "b" }, // no jobCount → 1 (e.g. API path)
      { result: "ERROR", error: "x" },
    ];
    expect(tally(outcomes, false)).toEqual({ confirmed: 8, errored: 1, aborted: false, retry: false });
  });

  it("reports aborted from an ABORTED outcome or the seed", () => {
    expect(tally([{ result: "ABORTED" }], false).aborted).toBe(true);
    expect(tally([], true).aborted).toBe(true);
    expect(tally([{ result: "CONFIRMED", signature: "a" }], false).aborted).toBe(false);
  });

  it("RETRY (API in-flight) is distinct from ABORTED: retry set, NOT a crash", () => {
    const result = tally([{ result: "CONFIRMED", signature: "a" }, { result: "RETRY" }], false);
    // confirmed counted; retry (not aborted) → consumer reschedules without burning the cap.
    expect(result).toEqual({ confirmed: 1, errored: 0, aborted: false, retry: true, retryAfterMs: undefined });
  });

  it("RETRY carries the LONGEST Retry-After hint across in-flight units", () => {
    const result = tally(
      [{ result: "RETRY", retryAfterMs: 5000 }, { result: "RETRY", retryAfterMs: 12000 }],
      false
    );
    expect(result.retry).toBe(true);
    expect(result.retryAfterMs).toBe(12000);
  });

  it("a real lease abort still dominates a RETRY (counts as a crash-loop attempt)", () => {
    // signal aborted seed true → aborted wins; the runner checks aborted before retry.
    const result = tally([{ result: "RETRY" }], true);
    expect(result.aborted).toBe(true);
  });
});

describe("markRecord", () => {
  it("builds positional array-filter paths for each field", () => {
    const { ctx, updateOne } = fakeCtx();

    markRecord(ctx, 3, { status: "CONFIRMED", signature: "sig", blob: null });

    expect(updateOne).toHaveBeenCalledWith(
      { _id: ctx.taskId },
      {
        $set: {
          "transactions.$[u].status": "CONFIRMED",
          "transactions.$[u].signature": "sig",
          "transactions.$[u].blob": null,
        },
      },
      { arrayFilters: [{ "u.unit": 3 }] }
    );
  });
});

describe("applyOutcome", () => {
  it("CONFIRMED: marks the record confirmed and runs onConfirmed", async () => {
    const { ctx, updateOne, onConfirmed } = fakeCtx();

    const out = await applyOutcome(ctx, record({ unit: 1, jobs: ["job-1"], runs: ["run-1"] }), {
      result: "CONFIRMED",
      signature: "sig-1",
    });

    expect(out).toEqual({ result: "CONFIRMED", signature: "sig-1", jobCount: 1 });
    expect(updateOne).toHaveBeenCalledOnce();
    expect(onConfirmed).toHaveBeenCalledWith(1, "sig-1", "job-1", "run-1", undefined);
  });

  it("CONFIRMED: fans onConfirmed out once per packed job and reports the job count", async () => {
    const { ctx, updateOne, onConfirmed } = fakeCtx();

    const out = await applyOutcome(
      ctx,
      record({ unit: 4, jobs: ["j-a", "j-b", "j-c"], runs: ["r-a", "r-b", "r-c"] }),
      { result: "CONFIRMED", signature: "sig-bulk" }
    );

    expect(out).toEqual({ result: "CONFIRMED", signature: "sig-bulk", jobCount: 3 });
    // One record patch (status/blob), one onConfirmed per job in the bucket.
    expect(updateOne).toHaveBeenCalledOnce();
    expect(onConfirmed).toHaveBeenCalledTimes(3);
    expect(onConfirmed).toHaveBeenNthCalledWith(1, 4, "sig-bulk", "j-a", "r-a", undefined);
    expect(onConfirmed).toHaveBeenNthCalledWith(3, 4, "sig-bulk", "j-c", "r-c", undefined);
  });

  it("CONFIRMED: hands each job its assigned node from the index-aligned record", async () => {
    const { ctx, onConfirmed } = fakeCtx();

    await applyOutcome(
      ctx,
      record({
        unit: 2,
        jobs: ["j-a", "j-b"],
        runs: ["r-a", "r-b"],
        nodes: ["n-a", "n-b"],
        markets: ["m-a", "m-b"],
      }),
      { result: "CONFIRMED", signature: "sig-assign" }
    );

    expect(onConfirmed).toHaveBeenNthCalledWith(1, 2, "sig-assign", "j-a", "r-a", {
      node: "n-a",
      market: "m-a",
    });
    expect(onConfirmed).toHaveBeenNthCalledWith(2, 2, "sig-assign", "j-b", "r-b", {
      node: "n-b",
      market: "m-b",
    });
  });

  it("CONFIRMED: tolerates the legacy single-job record shape", async () => {
    const { ctx, onConfirmed } = fakeCtx();

    const out = await applyOutcome(ctx, record({ unit: 9, job: "old-job", run: "old-run" }), {
      result: "CONFIRMED",
      signature: "sig-old",
    });

    expect(out).toEqual({ result: "CONFIRMED", signature: "sig-old", jobCount: 1 });
    expect(onConfirmed).toHaveBeenCalledWith(9, "sig-old", "old-job", "old-run", undefined);
  });

  it("ERROR: marks SENT and runs onError", async () => {
    const { ctx, onError } = fakeCtx();

    await applyOutcome(ctx, record({ unit: 2 }), { result: "ERROR", error: "boom", signature: "sig-err" });

    expect(onError).toHaveBeenCalledWith(2, "boom", "sig-err");
  });

  it("EXPIRED: marks SENT, no handler fired", async () => {
    const { ctx, updateOne, onConfirmed, onError } = fakeCtx();

    await applyOutcome(ctx, record(), { result: "EXPIRED" });

    expect(updateOne).toHaveBeenCalledOnce();
    expect(onConfirmed).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it("ABORTED: no write, no handler", async () => {
    const { ctx, updateOne, onConfirmed, onError } = fakeCtx();

    await applyOutcome(ctx, record(), { result: "ABORTED" });

    expect(updateOne).not.toHaveBeenCalled();
    expect(onConfirmed).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });
});
