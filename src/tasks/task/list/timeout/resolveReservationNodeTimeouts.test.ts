import { describe, it, expect, vi, beforeEach } from "vitest";
import { ObjectId } from "mongodb";

import type { EventsCollection, OutstandingTasksDocument, TasksCollection } from "../../../../types/index.js";

const getMarketJobTimeout = vi.fn();

vi.mock("../../../../kit/marketTimeout.js", () => ({
  getMarketJobTimeout: (...a: unknown[]) => getMarketJobTimeout(...a),
  forgetMarketJobTimeout: vi.fn(),
}));

import { resolveReservationNodeTimeouts } from "./resolveReservationNodeTimeouts.js";

const tasksUpdateOne = vi.fn();
const eventsInsertOne = vi.fn();
const eventsUpdateOne = vi.fn();
const tasks = { updateOne: tasksUpdateOne } as unknown as TasksCollection;
const events = { insertOne: eventsInsertOne, updateOne: eventsUpdateOne } as unknown as EventsCollection;
const setRetrySignal = vi.fn();

const task = { _id: new ObjectId(), deploymentId: "dep-1", deployment: { timeout: 180 } } as unknown as OutstandingTasksDocument;
const reservationOf = (...timeouts: (number | undefined)[]) => ({
  expiresAt: null,
  nodes: timeouts.map((timeout, i) => ({ node: `node-${i}`, market: "market-1", timeout })),
});
const resolve = (reservation: ReturnType<typeof reservationOf>, apiKey: boolean) =>
  resolveReservationNodeTimeouts({ tasks, events, task, reservation, persist: true, apiKey, setRetrySignal });

beforeEach(() => {
  vi.clearAllMocks();
  getMarketJobTimeout.mockResolvedValue(1800);
});

describe("resolveReservationNodeTimeouts", () => {
  it("gives every node of a new reservation its clamped timeout, and persists it", async () => {
    const reservation = reservationOf(undefined, undefined);

    expect(await resolve(reservation, false)).toBe(true);

    expect(reservation.nodes.map((n) => n.timeout)).toEqual([1800, 1800]);
    expect(tasksUpdateOne).toHaveBeenCalledWith({ _id: task._id }, { $set: { reservation } });
  });

  it("self-custody: re-clamps a frozen timeout the market was lowered below", async () => {
    const reservation = reservationOf(3600, 1200);

    await resolve(reservation, false);

    expect(reservation.nodes.map((n) => n.timeout)).toEqual([1800, 1200]);
    expect(tasksUpdateOne).toHaveBeenCalledOnce();
  });

  it("self-custody: leaves timeouts that still fit, without a write", async () => {
    const reservation = reservationOf(1800, 1200);

    await resolve(reservation, false);

    expect(reservation.nodes.map((n) => n.timeout)).toEqual([1800, 1200]);
    expect(tasksUpdateOne).not.toHaveBeenCalled();
  });

  it("API key: keeps the frozen payload and reports a timeout the market no longer allows", async () => {
    const reservation = reservationOf(3600, 3600);

    expect(await resolve(reservation, true)).toBe(true);

    expect(reservation.nodes.map((n) => n.timeout)).toEqual([3600, 3600]);
    expect(tasksUpdateOne).not.toHaveBeenCalled();
    expect(eventsUpdateOne).toHaveBeenCalledOnce();
    expect(eventsUpdateOne.mock.calls[0][1].$setOnInsert.message).toContain(
      "The LIST timeout of 3600s exceeds the jobTimeout of 1800s in market market-1."
    );
  });

  it("records the error and holds off when a market cannot be read", async () => {
    getMarketJobTimeout.mockRejectedValueOnce(new Error("rpc down"));

    expect(await resolve(reservationOf(undefined), false)).toBe(false);

    expect(eventsInsertOne).toHaveBeenCalledWith(
      expect.objectContaining({ type: "JOB_LIST_ERROR", message: expect.stringContaining("rpc down") })
    );
    expect(setRetrySignal).toHaveBeenCalled();
  });
});
