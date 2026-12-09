import { describe, it, expect, vi, beforeEach } from "vitest";
import { ObjectId, type Db } from "mongodb";

import { DeploymentStrategy } from "../../../types/index.js";
import type { OutstandingTasksDocument, TaskReservation, TaskReservationRequest, TxRecord } from "../../../types/index.js";
import type { OrchestrateResult } from "../../execution/orchestrate/types.js";
import type * as MarketTimeout from "../../../kit/marketTimeout.js";
import type * as Wanted from "../../queue/wanted/index.js";
import type * as ListEvents from "./events/index.js";
import type * as DefinitionHash from "./resolveDefinitionHash.js";

const order: string[] = [];
const reconcileUnits = vi.fn();
type Write = (...a: unknown[]) => Promise<{ acknowledged: boolean }>;
const tasksUpdateOne = vi.fn<Write>(async () => ({ acknowledged: true }));
const deploymentsUpdateOne = vi.fn<Write>(async () => ({ acknowledged: true }));
const eventsInsertOne = vi.fn<Write>(async () => ({ acknowledged: true }));
const onListExit = vi.fn<typeof ListEvents.onListExit>(async () => {});
const onListConfirmed = vi.fn();
const requestReservation = vi.fn();
const scheduleTask = vi.fn();
const vaultKey = { value: "solana-secret-key" };

vi.mock("../../execution/orchestrate/index.js", () => ({
  reconcileUnits: (...a: unknown[]) => reconcileUnits(...a),
}));
vi.mock("../../../repositories/index.js", () => ({
  getRepository: (name: string) => ({
    collection:
      name === "events"
        ? { insertOne: (...a: unknown[]) => eventsInsertOne(...a) }
        : name === "deployments"
          ? { updateOne: (...a: unknown[]) => deploymentsUpdateOne(...a) }
          : {
            updateOne: (...a: unknown[]) => {
              order.push("persist");
              return tasksUpdateOne(...a);
            },
          },
  }),
}));
vi.mock("../../../worker/Worker.js", () => ({
  VaultWorker: vi.fn(function () {
    order.push("spawn");
  }),
  workerErrorFormatter: (error: unknown) => String(error),
}));
vi.mock("../../../vault/decrypt.js", () => ({
  decryptWithKey: () => vaultKey.value,
}));
vi.mock("../../../client/hostManager/index.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  requestReservation: (...a: unknown[]) => {
    order.push("request");
    return requestReservation(...a);
  },
}));
vi.mock("../../scheduleTask.js", () => ({
  scheduleTask: (...a: unknown[]) => scheduleTask(...a),
}));
const checkTaskWanted = vi.fn<typeof Wanted.checkTaskWanted>(async () => true);
vi.mock("../../queue/wanted/index.js", () => ({
  checkTaskWanted: (...a: Parameters<typeof checkTaskWanted>) => checkTaskWanted(...a),
}));
const checkListFunds = vi.fn();
vi.mock("./funds.js", () => ({
  checkListFunds: (...a: unknown[]) => checkListFunds(...a),
}));
const getMarketJobTimeout = vi.fn<typeof MarketTimeout.getMarketJobTimeout>(async () => 3600);
vi.mock("../../../kit/marketTimeout.js", () => ({
  getMarketJobTimeout: (...a: Parameters<typeof getMarketJobTimeout>) => getMarketJobTimeout(...a),
}));
const resolveListDefinitionHash = vi.fn<typeof DefinitionHash.resolveListDefinitionHash>(() => "QmDefinition");
vi.mock("./resolveDefinitionHash.js", () => ({
  resolveListDefinitionHash: (...a: Parameters<typeof resolveListDefinitionHash>) => resolveListDefinitionHash(...a),
}));
const onListError = vi.fn(
  (
    _events: unknown,
    _task: unknown,
    error: string,
    setRetrySignal: (signal: { insufficientFunds: boolean }) => void
  ) => setRetrySignal({ insufficientFunds: String(error).includes("InsufficientFundsForRent") })
);
vi.mock("./events/index.js", () => ({
  onListConfirmed: (...a: unknown[]) => onListConfirmed(...a),
  // Mirror the real handler's relevant behaviour: flag the run as retryable.
  onListError: (...a: Parameters<typeof onListError>) => onListError(...a),
  onListExit: (...a: Parameters<typeof onListExit>) => onListExit(...a),
}));

import { HostManagerError } from "../../../client/hostManager/index.js";
import { classifyTaskError } from "../retry/index.js";
import { setConfig } from "../../../config/index.js";
import { VaultWorker } from "../../../worker/Worker.js";
import { runListTask } from "./run.js";

// These cases never hit the negative-balance path, so `db` is only a placeholder.
const db = {} as Db;
const signal = () => new AbortController().signal;
const inAMinute = () => new Date(Date.now() + 60_000);

function makeTask(over: {
  target_count?: number;
  ipfs_definition_hash?: string;
  timeout_seconds?: number;
  replicas: number;
  strategy?: string;
  timeout?: number;
  jobs?: unknown[];
  market?: string | null;
  requirements?: Record<string, number | string | boolean | string[]> | null;
  job?: string;
  active_revision?: number;
  reservation?: TaskReservation;
  reservation_request?: TaskReservationRequest;
  transactions?: TxRecord[];
  assign_posted_at?: Date;
}): OutstandingTasksDocument {
  return {
    _id: new ObjectId(),
    deploymentId: "dep-1",
    target_count: over.target_count,
    ipfs_definition_hash: over.ipfs_definition_hash,
    timeout_seconds: over.timeout_seconds,
    reservation: over.reservation,
    reservation_request: over.reservation_request,
    job: over.job,
    // A task that fixed its plan fixed its revision with it.
    active_revision: over.active_revision ?? (over.target_count != null ? 1 : undefined),
    assign_posted_at: over.assign_posted_at,
    transactions: over.transactions ?? [],
    jobs: over.jobs ?? [],
    deployment: {
      replicas: over.replicas,
      strategy: over.strategy ?? "SIMPLE",
      ...("timeout" in over ? { timeout: over.timeout } : { timeout: 60 }),
      vault: { vault_key: "k" },
      active_revision: 1,
      // No market: the reserving kind (one with a market lists into its queue).
      market: over.market === undefined ? null : over.market,
      requirements: over.requirements ?? null,
      status: "RUNNING",
    },
  } as unknown as OutstandingTasksDocument;
}

/** A reconcile with nothing to resume: ask the factory for `target` fresh units. */
function reconcileFresh(result: OrchestrateResult = { confirmed: 0, errored: 0, aborted: false, retry: false }) {
  reconcileUnits.mockImplementation(
    async ({ makeWorker, target }: { makeWorker: (count: number, startUnit: number) => unknown; target: number }) => {
      await makeWorker(target, 0);
      return result;
    }
  );
}

type Node = { nodeAddress: string; market: string };

function fulfilled(nodes: Node[], requested = nodes.length) {
  return {
    key: "k",
    status: "fulfilled",
    requested,
    nodes,
    holdExpiresAt: inAMinute().toISOString(),
    expiresAt: inAMinute().toISOString(),
  };
}

function answered(status: "waiting" | "expired" | "cancelled", requested = 1) {
  return { key: "k", status, requested, nodes: [], holdExpiresAt: null, expiresAt: inAMinute().toISOString() };
}

/** A request host-manager already answered `waiting`: only a marker is stored, never its terms. */
const pendingRequest = (): TaskReservationRequest => ({ since: new Date(Date.now() - 60_000) });

/** The options of the hand-off LIST task the run scheduled, if any. */
const handOff = () => scheduleTask.mock.calls.map(([, type, deploymentId, , due, options]) => ({ type, deploymentId, due, options }));

const spawnedWorkerData = () =>
  vi.mocked(VaultWorker).mock.calls.map(([, options]) => (options as { workerData: Record<string, unknown> }).workerData);

const spawnedNodes = () => spawnedWorkerData().map((data) => data.nodes);

const eventTypes = () => eventsInsertOne.mock.calls.map(([event]) => (event as { type: string }).type);

beforeEach(() => {
  order.length = 0;
  reconcileUnits.mockReset().mockResolvedValue({ confirmed: 5, errored: 0, aborted: false });
  tasksUpdateOne.mockReset().mockResolvedValue({ acknowledged: true });
  deploymentsUpdateOne.mockReset().mockResolvedValue({ acknowledged: true });
  eventsInsertOne.mockReset().mockResolvedValue({ acknowledged: true });
  onListExit.mockReset().mockResolvedValue(undefined);
  onListConfirmed.mockReset();
  onListError.mockClear();
  requestReservation.mockReset();
  scheduleTask.mockReset().mockResolvedValue(true);
  vi.mocked(VaultWorker).mockClear();
  resolveListDefinitionHash.mockReset().mockReturnValue("QmDefinition");
  checkTaskWanted.mockReset().mockResolvedValue(true);
  checkListFunds.mockReset().mockResolvedValue(null); // unchecked: request as is
  vaultKey.value = "solana-secret-key";
});

describe("runListTask target", () => {
  it("hands the frozen definition hash to the signer worker", async () => {
    requestReservation.mockResolvedValue(fulfilled([{ nodeAddress: "n1", market: "m" }]));
    reconcileFresh();
    const task = makeTask({ target_count: 1, replicas: 1 });

    await runListTask(db, task, signal());

    expect(resolveListDefinitionHash).toHaveBeenCalledWith(task.deployment, task.revisions, 1);
    expect(VaultWorker).toHaveBeenCalledWith(
      expect.any(String),
      { workerData: expect.objectContaining({ ipfs_definition_hash: "QmDefinition" }) }
    );
  });

  it("propagates a resolution failure before signing (consumer abandons for reclaim)", async () => {
    resolveListDefinitionHash.mockImplementation(() => {
      throw new Error("Active revision not found");
    });
    const task = makeTask({ target_count: 1, replicas: 1 });

    await expect(runListTask(db, task, signal())).rejects.toThrow("Active revision not found");
    expect(reconcileUnits).not.toHaveBeenCalled();
    expect(onListExit).not.toHaveBeenCalled();
  });

  it("uses the frozen target and hash on reclaim without re-resolving or re-persisting", async () => {
    // target_count frozen at 5, but the (reloaded) deployment now says 20 replicas.
    const task = makeTask({ target_count: 5, ipfs_definition_hash: "QmFrozen", replicas: 20 });

    await runListTask(db, task, signal());

    expect(reconcileUnits).toHaveBeenCalledWith(expect.objectContaining({ target: 5 }));
    expect(resolveListDefinitionHash).not.toHaveBeenCalled();
    expect(tasksUpdateOne).not.toHaveBeenCalled(); // already frozen — no re-persist
  });

  it("lists the plan it fixes on the first attempt", async () => {
    const task = makeTask({ replicas: 8, strategy: DeploymentStrategy.SIMPLE, jobs: [] });

    await runListTask(db, task, signal());

    expect(tasksUpdateOne).toHaveBeenCalledExactlyOnceWith(
      { _id: task._id },
      { $set: { active_revision: 1, target_count: 8, ipfs_definition_hash: "QmDefinition" } }
    );
    expect(reconcileUnits).toHaveBeenCalledWith(expect.objectContaining({ target: 8 }));
  });

  it("reschedules (RETRY) instead of failing terminally on a handled error", async () => {
    reconcileUnits.mockImplementation(async ({ handlers }: { handlers: { onError: (u: number, e: string) => void } }) => {
      await handlers.onError(0, "Transaction simulation failed");
      return { confirmed: 0, errored: 1, aborted: false, retry: false };
    });
    const task = makeTask({ target_count: 1, replicas: 1 });

    const result = await runListTask(db, task, signal());

    expect(result.outcome).toBe("RETRY");
    expect(result.retryAfterMs).toBeGreaterThan(0);
    expect(onListExit).not.toHaveBeenCalled(); // no terminal side effects on a retry
  });

  it("honours the CM Retry-After cadence for an in-flight RETRY (no escalation)", async () => {
    reconcileUnits.mockResolvedValue({ confirmed: 0, errored: 0, aborted: false, retry: true, retryAfterMs: 2000 });
    const task = makeTask({ target_count: 1, replicas: 1 });

    const result = await runListTask(db, task, signal());

    expect(result.outcome).toBe("RETRY");
    expect(result.retryAfterMs).toBe(2000); // CM cadence honoured, not floored to the error ladder
  });
});


describe("runListTask reservation (self-custody)", () => {
  it("records the request (keyed by the task id) before sending it, and the fill before the worker signs", async () => {
    requestReservation.mockResolvedValue(
      fulfilled([
        { nodeAddress: "n1", market: "m" },
        { nodeAddress: "n2", market: "m" },
      ])
    );
    reconcileFresh({ confirmed: 2, errored: 0, aborted: false, retry: false });
    const task = makeTask({ target_count: 2, ipfs_definition_hash: "QmFrozen", replicas: 2 });

    const result = await runListTask(db, task, signal());

    expect(requestReservation).toHaveBeenCalledExactlyOnceWith(
      { key: task._id.toHexString(), count: 2, ttlSeconds: 900 },
      expect.any(AbortSignal)
    );
    expect(tasksUpdateOne.mock.calls).toEqual([
      // A marker only: the terms are sent, never stored.
      [{ _id: task._id }, { $set: { reservation_request: {} } }],
      [
        { _id: task._id },
        {
          $set: {
            reservation: {
              expiresAt: expect.any(Date),
              nodes: [
                { node: "n1", market: "m", timeout: 3600 },
                { node: "n2", market: "m", timeout: 3600 },
              ],
            },
          },
          $unset: { reservation_request: "" },
        },
      ],
    ]);
    // The request is on the task before host-manager sees it, the nodes before anything is signed.
    expect(order).toEqual(["persist", "request", "persist", "spawn"]);
    expect(spawnedNodes()).toEqual([
      [
        { node: "n1", market: "m", timeout: 3600 },
        { node: "n2", market: "m", timeout: 3600 },
      ],
    ]);
    expect(eventTypes()).toEqual(["JOB_RESERVE_CONFIRMED"]);
    expect(scheduleTask).not.toHaveBeenCalled();
    expect(result.outcome).toBe("COMPLETED");
  });

  it("requests across markets when the deployment has none: no market is sent", async () => {
    requestReservation.mockResolvedValue(fulfilled([{ nodeAddress: "n1", market: "premium-a" }]));
    reconcileFresh({ confirmed: 1, errored: 0, aborted: false, retry: false });
    const requirements = { name: ["RTX 4090", "RTX 5090"] };
    const task = makeTask({ target_count: 1, ipfs_definition_hash: "Qm", replicas: 1, market: null, requirements });

    await runListTask(db, task, signal());

    expect(requestReservation.mock.calls[0][0]).toEqual({
      key: task._id.toHexString(),
      requirements,
      count: 1,
      ttlSeconds: 900,
    });
    expect(spawnedNodes()).toEqual([[{ node: "n1", market: "premium-a", timeout: 3600 }]]);
  });

  it("records each confirmed job's node and its own market from the reservation", async () => {
    requestReservation.mockResolvedValue(fulfilled([{ nodeAddress: "n1", market: "m" }]));
    reconcileUnits.mockImplementation(
      async ({ makeWorker, handlers }: {
        makeWorker: (count: number, startUnit: number) => unknown;
        handlers: {
          onConfirmed: (
            u: number,
            s: string,
            j?: string,
            r?: string,
            n?: { node: string; market: string }
          ) => unknown;
        };
      }) => {
        await makeWorker(1, 0);
        await handlers.onConfirmed(0, "sig-1", "job-1", "run-1", { node: "n1", market: "m" });
        return { confirmed: 1, errored: 0, aborted: false, retry: false };
      }
    );
    const task = makeTask({ target_count: 1, ipfs_definition_hash: "Qm", replicas: 1 });

    await runListTask(db, task, signal());

    expect(onListConfirmed).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      task,
      "sig-1",
      "job-1",
      { node: "n1", market: "m" }
    );
  });

  it("on reclaim within the hold (or after the webhook), reuses the recorded nodes and skips the ones already assigned", async () => {
    reconcileFresh({ confirmed: 2, errored: 0, aborted: false, retry: false });
    const task = makeTask({
      target_count: 2,
      ipfs_definition_hash: "Qm",
      replicas: 2,
      reservation: {
        expiresAt: inAMinute(),
        nodes: [
          { node: "n1", market: "m", timeout: 3600 },
          { node: "n2", market: "m", timeout: 3600 },
        ],
      },
      transactions: [{ unit: 0, signature: "s", lastValidBlockHeight: 1, status: "SENT", jobs: ["j1"], nodes: ["n1"] }],
    });

    await runListTask(db, task, signal());

    expect(requestReservation).not.toHaveBeenCalled(); // the task's one request is already filled
    expect(tasksUpdateOne).not.toHaveBeenCalled();
    expect(spawnedNodes()).toEqual([[{ node: "n2", market: "m", timeout: 3600 }]]); // n1 was already assigned
  });

  it("reuses a live hold in any market when the deployment has none", async () => {
    reconcileFresh({ confirmed: 2, errored: 0, aborted: false, retry: false });
    const task = makeTask({
      target_count: 2,
      ipfs_definition_hash: "Qm",
      replicas: 2,
      market: null,
      reservation: {
        expiresAt: inAMinute(),
        nodes: [
          { node: "n1", market: "premium-a" },
          { node: "n2", market: "premium-b" },
        ],
      },
    });

    await runListTask(db, task, signal());

    expect(requestReservation).not.toHaveBeenCalled();
    expect(spawnedNodes()).toEqual([
      [
        { node: "n1", market: "premium-a", timeout: 3600 },
        { node: "n2", market: "premium-b", timeout: 3600 },
      ],
    ]);
  });

  it("a fill that is spent (every node used after an assign error) hands off after the cooldown", async () => {
    reconcileFresh();
    const task = makeTask({
      target_count: 2,
      ipfs_definition_hash: "Qm",
      replicas: 2,
      reservation: {
        expiresAt: inAMinute(),
        nodes: [
          { node: "n1", market: "m" },
          { node: "n2", market: "m" },
        ],
      },
      // The bucket that carried n1 + n2 failed on chain (program error).
      transactions: [{ unit: 0, signature: "s", lastValidBlockHeight: 1, status: "SENT", jobs: ["j1", "j2"], nodes: ["n1", "n2"] }],
    });

    const result = await runListTask(db, task, signal());

    expect(requestReservation).not.toHaveBeenCalled(); // never a second request for this task
    expect(VaultWorker).not.toHaveBeenCalled();
    expect(handOff()[0].options).toMatchObject({ limit: 2, handoff_of: task._id });
    expect(handOff()[0].due.getTime()).toBeGreaterThanOrEqual(Date.now() + 29_000);
    expect(result.outcome).toBe("COMPLETED");
  });

  it("a lapsed hold is never assigned: the task hands off", async () => {
    reconcileFresh();
    const task = makeTask({
      target_count: 1,
      ipfs_definition_hash: "Qm",
      replicas: 1,
      reservation: { expiresAt: new Date(Date.now() - 1), nodes: [{ node: "n1", market: "m" }] },
    });

    await runListTask(db, task, signal());

    expect(VaultWorker).not.toHaveBeenCalled();
    expect(handOff()).toHaveLength(1);
  });

  it("no capacity yet: parks until renewal, says so once, and is not an error", async () => {
    requestReservation.mockResolvedValue(answered("waiting", 3));
    reconcileFresh();
    const task = makeTask({ target_count: 3, ipfs_definition_hash: "Qm", replicas: 3 });

    const result = await runListTask(db, task, signal());

    expect(result).toEqual({ outcome: "PARKED", successCount: 0 }); // the consumer parks it for reservation_renew_ms
    expect(VaultWorker).not.toHaveBeenCalled();
    expect(tasksUpdateOne).toHaveBeenLastCalledWith(
      { _id: task._id, reservation_request: { $exists: true } },
      { $set: { "reservation_request.since": expect.any(Date) } }
    );
    expect(eventTypes()).toEqual(["JOB_RESERVE_WAITING"]);
    expect(eventsInsertOne.mock.calls[0][0]).toMatchObject({ message: "Waiting for 3 matching node(s) in any premium market" });
    // None of the error path: no JOB_LIST_ERROR, no retry stamp or ERROR on the deployment, no hand-off.
    expect(onListError).not.toHaveBeenCalled();
    expect(deploymentsUpdateOne).not.toHaveBeenCalled();
    expect(scheduleTask).not.toHaveBeenCalled();
    expect(onListExit).not.toHaveBeenCalled();
  });

  it("renews a parked request under the same key, and stays quiet while it keeps waiting", async () => {
    requestReservation.mockResolvedValue(answered("waiting"));
    reconcileFresh();
    const task = makeTask({ target_count: 1, ipfs_definition_hash: "Qm", replicas: 1, reservation_request: pendingRequest() });

    const result = await runListTask(db, task, signal());

    expect(requestReservation).toHaveBeenCalledExactlyOnceWith(
      { key: task._id.toHexString(), count: 1, ttlSeconds: 900 },
      expect.any(AbortSignal)
    );
    expect(result.outcome).toBe("PARKED");
    expect(tasksUpdateOne).not.toHaveBeenCalled(); // same request, already noted as waiting
    expect(eventsInsertOne).not.toHaveBeenCalled(); // JOB_RESERVE_WAITING is once per request
  });

  it("a renewal that comes back fulfilled (missed webhook) records the nodes and assigns them", async () => {
    requestReservation.mockResolvedValue(fulfilled([{ nodeAddress: "n1", market: "m" }]));
    reconcileFresh({ confirmed: 1, errored: 0, aborted: false, retry: false });
    const task = makeTask({ target_count: 1, ipfs_definition_hash: "Qm", replicas: 1, reservation_request: pendingRequest() });

    const result = await runListTask(db, task, signal());

    expect(requestReservation).toHaveBeenCalledTimes(1);
    expect(spawnedNodes()).toEqual([[{ node: "n1", market: "m", timeout: 3600 }]]);
    expect(result.outcome).toBe("COMPLETED");
  });

  it.each([
    ["expired", answered("expired")],
    ["cancelled", answered("cancelled")],
    ["a replayed fill whose hold lapsed", { ...fulfilled([{ nodeAddress: "n1", market: "m" }]), holdExpiresAt: new Date(Date.now() - 1).toISOString() }],
  ])("a renewal answered %s hands what is missing to a new LIST task after the cooldown", async (_case, response) => {
    requestReservation.mockResolvedValue(response);
    reconcileFresh();
    const task = makeTask({ target_count: 1, ipfs_definition_hash: "Qm", replicas: 1, reservation_request: pendingRequest() });

    const result = await runListTask(db, task, signal());

    expect(requestReservation).toHaveBeenCalledTimes(1); // no second request from this task
    expect(VaultWorker).not.toHaveBeenCalled();
    expect(handOff()).toEqual([
      {
        type: "LIST",
        deploymentId: "dep-1",
        due: expect.any(Date),
        options: { limit: 1, job: undefined, active_revision: undefined, handoff_of: task._id },
      },
    ]);
    // Backed off: a chain of lapsed or expired requests cannot spin.
    expect(handOff()[0].due.getTime()).toBeGreaterThanOrEqual(Date.now() + 29_000);
    expect(eventTypes()).toEqual(["JOB_RESERVE_SHORTFALL"]);
    expect(onListError).not.toHaveBeenCalled();
    expect(result.outcome).toBe("COMPLETED");
  });

  it("a renewal after the deployment's terms changed sends the new terms; host-manager's 409 hands off at once", async () => {
    requestReservation.mockRejectedValue(new HostManagerError(409, "Request key reused with different terms"));
    reconcileFresh();
    const task = makeTask({
      target_count: 1,
      ipfs_definition_hash: "Qm",
      replicas: 1,
      requirements: { gpu: "H100" },
      reservation_request: pendingRequest(),
    });

    const result = await runListTask(db, task, signal());

    expect(requestReservation).toHaveBeenCalledExactlyOnceWith(
      { key: task._id.toHexString(), requirements: { gpu: "H100" }, count: 1, ttlSeconds: 900 },
      expect.any(AbortSignal)
    );
    expect(onListError).not.toHaveBeenCalled(); // not an error: the deployment moved on
    expect(deploymentsUpdateOne).not.toHaveBeenCalled();
    expect(handOff()[0].options).toMatchObject({ limit: 1, handoff_of: task._id });
    expect(handOff()[0].due.getTime()).toBeLessThanOrEqual(Date.now());
    expect(result.outcome).toBe("COMPLETED");
  });

  it("a partial fill assigns what came back and hands the remainder to a new LIST task straight away", async () => {
    requestReservation.mockResolvedValue(fulfilled([{ nodeAddress: "n1", market: "m" }], 3));
    reconcileFresh({ confirmed: 1, errored: 0, aborted: false, retry: false });
    const task = makeTask({ target_count: 3, ipfs_definition_hash: "Qm", replicas: 3 });

    const result = await runListTask(db, task, signal());

    expect(requestReservation).toHaveBeenCalledTimes(1);
    expect(spawnedNodes()).toEqual([[{ node: "n1", market: "m", timeout: 3600 }]]);
    expect(handOff()[0].options).toMatchObject({ limit: 2, handoff_of: task._id });
    expect(handOff()[0].due.getTime()).toBeLessThanOrEqual(Date.now()); // no cooldown: this round made progress
    expect(eventTypes()).toEqual(["JOB_RESERVE_CONFIRMED", "JOB_RESERVE_SHORTFALL"]);
    expect(eventsInsertOne.mock.calls[1][0]).toMatchObject({ message: "2 job(s) still need a node: requested again by a new LIST task" });
    expect(onListError).not.toHaveBeenCalled();
    expect(deploymentsUpdateOne).not.toHaveBeenCalled();
    expect(onListExit).toHaveBeenCalledWith(task);
    expect(result).toEqual({ outcome: "COMPLETED", successCount: 1 });
  });

  it("held nodes that got no job (a tx that never landed) hand off after the cooldown", async () => {
    requestReservation.mockResolvedValue(fulfilled([{ nodeAddress: "n1", market: "m" }]));
    reconcileFresh({ confirmed: 0, errored: 0, aborted: false, retry: false });
    const task = makeTask({ target_count: 1, ipfs_definition_hash: "Qm", replicas: 1 });

    const result = await runListTask(db, task, signal());

    expect(spawnedNodes()).toEqual([[{ node: "n1", market: "m", timeout: 3600 }]]);
    expect(handOff()[0].options).toMatchObject({ limit: 1, handoff_of: task._id });
    // Backed off: an immediate hand-off would release n1 and re-reserve it at once.
    expect(handOff()[0].due.getTime()).toBeGreaterThanOrEqual(Date.now() + 29_000);
    expect(eventTypes()).toEqual(["JOB_RESERVE_CONFIRMED", "JOB_RESERVE_SHORTFALL"]);
    expect(result).toEqual({ outcome: "COMPLETED", successCount: 0 });
  });

  it("a hand-off carries the rotated job of an INFINITE rotation LIST, and lists the revision active when it runs", async () => {
    requestReservation.mockResolvedValue(answered("expired"));
    reconcileFresh();
    const task = makeTask({
      target_count: 1,
      ipfs_definition_hash: "Qm",
      replicas: 2,
      strategy: DeploymentStrategy.INFINITE,
      job: "rotated-job",
      active_revision: 4,
      reservation_request: pendingRequest(),
    });

    await runListTask(db, task, signal());

    expect(handOff()[0].options).toEqual({
      limit: 1,
      job: "rotated-job",
      handoff_of: task._id,
    });
  });

  it("a reclaimed task that already handed off does not announce it twice", async () => {
    scheduleTask.mockResolvedValue(false); // the idempotent hand-off already exists
    requestReservation.mockResolvedValue(answered("expired"));
    reconcileFresh();
    const task = makeTask({ target_count: 1, ipfs_definition_hash: "Qm", replicas: 1, reservation_request: pendingRequest() });

    await runListTask(db, task, signal());

    expect(eventsInsertOne).not.toHaveBeenCalled();
  });

  it("does not hand off after an assign error: the error path retries with the cooldown", async () => {
    requestReservation.mockResolvedValue(fulfilled([{ nodeAddress: "n1", market: "m" }], 2));
    reconcileUnits.mockImplementation(async ({ makeWorker, handlers }: {
      makeWorker: (count: number, startUnit: number) => unknown;
      handlers: { onError: (u: number, e: string) => void };
    }) => {
      await makeWorker(2, 0);
      await handlers.onError(0, "Transaction simulation failed");
      return { confirmed: 0, errored: 1, aborted: false, retry: false };
    });
    const task = makeTask({ target_count: 2, ipfs_definition_hash: "Qm", replicas: 2 });

    const result = await runListTask(db, task, signal());

    expect(scheduleTask).not.toHaveBeenCalled();
    expect(result.outcome).toBe("RETRY");
    expect(result.retryAfterMs).toBeGreaterThanOrEqual(30_000);
  });

  it("a fill with no node (never expected) hands off after the cooldown instead of looping", async () => {
    requestReservation.mockResolvedValue(fulfilled([], 2));
    reconcileFresh();
    const task = makeTask({ target_count: 2, ipfs_definition_hash: "Qm", replicas: 2 });

    const result = await runListTask(db, task, signal());

    expect(VaultWorker).not.toHaveBeenCalled();
    expect(handOff()[0].due.getTime()).toBeGreaterThanOrEqual(Date.now() + 29_000);
    expect(result.outcome).toBe("COMPLETED");
  });

  it("caps a request at host-manager's 50; the rest goes to a hand-off", async () => {
    requestReservation.mockResolvedValue(answered("waiting", 50));
    reconcileFresh();
    const task = makeTask({ target_count: 80, ipfs_definition_hash: "Qm", replicas: 80 });

    await runListTask(db, task, signal());

    expect(requestReservation.mock.calls[0][0]).toMatchObject({ count: 50 });
  });

  it("422 (bad requirements) fails the task terminally and flags the deployment ERROR with the message", async () => {
    requestReservation.mockRejectedValue(new HostManagerError(422, "Unknown metric: gpu_colour"));
    reconcileFresh();
    const task = makeTask({ target_count: 1, ipfs_definition_hash: "Qm", replicas: 1, requirements: { gpu_colour: "red" } });

    const result = await runListTask(db, task, signal());

    expect(result.outcome).toBe("FAILED");
    expect(VaultWorker).not.toHaveBeenCalled();
    expect(eventsInsertOne).toHaveBeenCalledWith(
      expect.objectContaining({ type: "JOB_LIST_ERROR", message: expect.stringContaining("Unknown metric: gpu_colour") })
    );
    expect(deploymentsUpdateOne).toHaveBeenCalledWith(
      { id: "dep-1", status: { $ne: "ARCHIVED" } },
      { $set: { status: "ERROR" } }
    );
  });

  it("asks for a TTL a minute past the renewal interval, so a parked request never lapses between renewals", async () => {
    setConfig("reservation_renew_ms", 60_000);
    requestReservation.mockResolvedValue(answered("waiting"));
    reconcileFresh();
    const task = makeTask({ target_count: 1, ipfs_definition_hash: "Qm", replicas: 1 });

    await runListTask(db, task, signal());

    expect(requestReservation.mock.calls[0][0]).toMatchObject({ ttlSeconds: 120 });
    setConfig("reservation_renew_ms", 14 * 60_000);
  });

  it("404 (unknown market) is fatal like any other 4xx", async () => {
    requestReservation.mockRejectedValue(new HostManagerError(404, "Unknown market"));
    reconcileFresh();
    const task = makeTask({ target_count: 1, ipfs_definition_hash: "Qm", replicas: 1 });

    const result = await runListTask(db, task, signal());

    expect(result.outcome).toBe("FAILED");
  });

  it("503 / no response retries after the cooldown, keeping the request so the same key is re-sent", async () => {
    requestReservation.mockRejectedValue(new HostManagerError(503, "Failed to read on-chain markets"));
    reconcileFresh();
    const task = makeTask({ target_count: 1, ipfs_definition_hash: "Qm", replicas: 1 });

    const result = await runListTask(db, task, signal());

    expect(result.outcome).toBe("RETRY");
    expect(result.retryAfterMs).toBeGreaterThanOrEqual(30_000);
    expect(onListError.mock.calls[0][2]).toContain("Failed to read on-chain markets");
    expect(tasksUpdateOne).toHaveBeenCalledExactlyOnceWith(
      { _id: task._id },
      { $set: { reservation_request: {} } }
    );
    expect(scheduleTask).not.toHaveBeenCalled();
  });
});

describe("runListTask funds check", () => {
  it("asks only for what the vault can afford, under its budget", async () => {
    checkListFunds.mockResolvedValue({ kind: "affordable", count: 1, budget: { maxJobPrice: 120 } });
    requestReservation.mockResolvedValue(fulfilled([{ nodeAddress: "n1", market: "m" }], 1));
    reconcileFresh({ confirmed: 1, errored: 0, aborted: false, retry: false });
    const task = makeTask({ target_count: 3, ipfs_definition_hash: "Qm", replicas: 3 });

    await runListTask(db, task, signal());

    expect(checkListFunds).toHaveBeenCalledWith(task, 3, expect.any(AbortSignal));
    expect(requestReservation).toHaveBeenCalledExactlyOnceWith(
      { key: task._id.toHexString(), count: 1, ttlSeconds: 900, maxJobPrice: 120 },
      expect.any(AbortSignal)
    );
    // The rest is handed off, as for any partial fill.
    expect(handOff()[0].options).toMatchObject({ limit: 2, handoff_of: task._id });
  });

  it("an unaffordable job sends no request and retries on the funds cooldown as INSUFFICIENT_FUNDS", async () => {
    const error = "Insufficient funds in vault: 0 NOS and 0 SOL available, 0.684 NOS and 0.004290 SOL needed per job";
    checkListFunds.mockResolvedValue({ kind: "insufficient", error });
    reconcileFresh();
    const task = makeTask({ target_count: 1, ipfs_definition_hash: "Qm", replicas: 1 });

    const result = await runListTask(db, task, signal());

    expect(requestReservation).not.toHaveBeenCalled();
    expect(tasksUpdateOne).not.toHaveBeenCalled(); // no request recorded
    expect(VaultWorker).not.toHaveBeenCalled();
    expect(onListError).toHaveBeenCalledWith(expect.anything(), task, error, expect.any(Function));
    expect(scheduleTask).not.toHaveBeenCalled();
    expect(result.outcome).toBe("RETRY");
  });

  it.each([
    ["the vault", "Insufficient funds in vault: 0 NOS and 0 SOL available, 0.36 NOS and 0.0032 SOL needed per job"],
    ["credits", "Insufficient credits: $0.074 available, $0.200 needed per job"],
  ])("a shortfall in %s waits on the slow funds ladder (it needs a top-up) and flags INSUFFICIENT_FUNDS", async (_case, error) => {
    // The real classification, not the suite's InsufficientFundsForRent-only stand-in.
    onListError.mockImplementationOnce((_events, _task, message, setRetrySignal) =>
      setRetrySignal(classifyTaskError(message))
    );
    checkListFunds.mockResolvedValue({ kind: "insufficient", error });
    reconcileFresh();
    const task = makeTask({ target_count: 1, ipfs_definition_hash: "Qm", replicas: 1 });

    const result = await runListTask(db, task, signal());

    expect(result.outcome).toBe("RETRY");
    expect(result.retryAfterMs).toBe(600_000); // first rung: 10 minutes, then 20, 40, … up to 6 h
    expect(deploymentsUpdateOne).toHaveBeenCalledWith(
      { id: "dep-1", status: "RUNNING" },
      { $set: { status: "INSUFFICIENT_FUNDS" } }
    );
  });

  it("a deployment that can never be paid for fails without a request", async () => {
    checkListFunds.mockResolvedValue({ kind: "fatal", error: "Credit-based jobs are only allowed on premium markets" });
    reconcileFresh();
    const task = makeTask({ target_count: 1, ipfs_definition_hash: "Qm", replicas: 1 });

    const result = await runListTask(db, task, signal());

    expect(requestReservation).not.toHaveBeenCalled();
    expect(eventsInsertOne.mock.calls[0][0]).toMatchObject({
      type: "JOB_LIST_ERROR",
      message: "Credit-based jobs are only allowed on premium markets",
    });
    expect(deploymentsUpdateOne).toHaveBeenCalledWith(expect.anything(), { $set: { status: "ERROR" } });
    expect(result.outcome).toBe("FAILED");
  });

  it("host-manager's 402 (no market within the budget) is a funds retry, not a failure", async () => {
    checkListFunds.mockResolvedValue({ kind: "affordable", count: 1, budget: { maxUsdPerHour: 0.1 } });
    requestReservation.mockRejectedValue(new HostManagerError(402, "no market is priced within its budget"));
    reconcileFresh();
    const task = makeTask({ target_count: 1, ipfs_definition_hash: "Qm", replicas: 1, market: null });

    const result = await runListTask(db, task, signal());

    expect(onListError.mock.calls[0][2]).toMatch(/^Insufficient funds/);
    expect(deploymentsUpdateOne).not.toHaveBeenCalledWith(expect.anything(), { $set: { status: "ERROR" } });
    expect(result.outcome).toBe("RETRY");
  });

  it("a held reservation is reused without checking funds again", async () => {
    reconcileFresh({ confirmed: 1, errored: 0, aborted: false, retry: false });
    const task = makeTask({
      target_count: 1,
      ipfs_definition_hash: "Qm",
      replicas: 1,
      reservation: { expiresAt: inAMinute(), nodes: [{ node: "n1", market: "m" }] },
    });

    await runListTask(db, task, signal());

    expect(checkListFunds).not.toHaveBeenCalled();
    expect(spawnedNodes()).toEqual([[{ node: "n1", market: "m", timeout: 3600 }]]);
  });
});

describe("runListTask once no longer wanted (drain)", () => {
  it("is judged again before reserving, and then requests, signs and hands off nothing", async () => {
    checkTaskWanted.mockResolvedValue(false);
    reconcileFresh({ confirmed: 0, errored: 0, aborted: false, retry: false });
    const task = makeTask({ target_count: 2, ipfs_definition_hash: "Qm", replicas: 2, reservation_request: pendingRequest() });

    const result = await runListTask(db, task, signal());

    expect(checkTaskWanted).toHaveBeenCalledWith(task);
    expect(requestReservation).not.toHaveBeenCalled();
    expect(VaultWorker).not.toHaveBeenCalled();
    expect(scheduleTask).not.toHaveBeenCalled();
    expect(onListExit).not.toHaveBeenCalled(); // no next cron firing either
    expect(result).toEqual({ outcome: "COMPLETED", successCount: 0 });
  });

  it("keeps what its resumed transactions confirmed and completes", async () => {
    checkTaskWanted.mockResolvedValue(false);
    reconcileUnits.mockImplementation(async ({ makeWorker }: { makeWorker: (count: number, startUnit: number) => unknown }) => {
      await makeWorker(1, 2); // two units resumed and confirmed, one short
      return { confirmed: 2, errored: 0, aborted: false, retry: false };
    });
    const task = makeTask({ target_count: 3, ipfs_definition_hash: "Qm", replicas: 3 });

    const result = await runListTask(db, task, signal());

    expect(VaultWorker).not.toHaveBeenCalled();
    expect(scheduleTask).not.toHaveBeenCalled(); // the shortfall is not handed off
    expect(result).toEqual({ outcome: "COMPLETED", successCount: 2 });
  });

  it("does not retry a handled error while draining", async () => {
    checkTaskWanted.mockResolvedValue(false);
    reconcileUnits.mockImplementation(
      async ({ makeWorker, handlers }: { makeWorker: (c: number, s: number) => unknown; handlers: { onError: (u: number, e: string) => void } }) => {
        await handlers.onError(0, "Transaction simulation failed");
        await makeWorker(1, 1);
        return { confirmed: 0, errored: 1, aborted: false, retry: false };
      }
    );
    const task = makeTask({ target_count: 1, ipfs_definition_hash: "Qm", replicas: 1 });

    const result = await runListTask(db, task, signal());

    expect(result.outcome).toBe("COMPLETED");
    expect(deploymentsUpdateOne).not.toHaveBeenCalled(); // no retry state stamped
  });

  describe("API-key path", () => {
    beforeEach(() => {
      vaultKey.value = "nos_api_key";
    });

    const posted = () =>
      makeTask({
        target_count: 2,
        ipfs_definition_hash: "Qm",
        replicas: 2,
        assign_posted_at: new Date(),
        reservation: {
          expiresAt: new Date(Date.now() - 1000), // a lapsed hold is re-sent all the same
          nodes: [
            { node: "n1", market: "m" },
            { node: "n2", market: "m" },
          ],
        },
      });

    it("re-sends the batch it posted, whole and under the same key, to record what landed", async () => {
      checkTaskWanted.mockResolvedValue(false);
      reconcileFresh({ confirmed: 2, errored: 0, aborted: false, retry: false });

      const result = await runListTask(db, posted(), signal());

      expect(requestReservation).not.toHaveBeenCalled();
      expect(spawnedNodes()).toEqual([
        [
          { node: "n1", market: "m", timeout: 3600 },
          { node: "n2", market: "m", timeout: 3600 },
        ],
      ]);
      expect(result).toEqual({ outcome: "COMPLETED", successCount: 2 });
    });

    it("comes back while the batch is still confirming", async () => {
      checkTaskWanted.mockResolvedValue(false);
      reconcileFresh({ confirmed: 0, errored: 0, aborted: false, retry: true, retryAfterMs: 3000 });

      const result = await runListTask(db, posted(), signal());

      expect(result).toEqual({ outcome: "RETRY", successCount: 0, retryAfterMs: 3000 });
    });

    it("sends nothing when it never posted a batch", async () => {
      checkTaskWanted.mockResolvedValue(false);
      reconcileFresh();
      const task = makeTask({
        target_count: 1,
        ipfs_definition_hash: "Qm",
        replicas: 1,
        reservation: { expiresAt: inAMinute(), nodes: [{ node: "n1", market: "m" }] }, // filled by the webhook, never posted
      });

      await runListTask(db, task, signal());

      expect(VaultWorker).not.toHaveBeenCalled();
    });
  });
});

describe("runListTask API-key path", () => {
  beforeEach(() => {
    vaultKey.value = "nos_api_key";
  });

  it("requests like self-custody, with the deployment's requirements, and hands the worker the whole hold", async () => {
    requestReservation.mockResolvedValue(
      fulfilled([
        { nodeAddress: "n1", market: "m" },
        { nodeAddress: "n2", market: "m" },
      ])
    );
    reconcileFresh({ confirmed: 2, errored: 0, aborted: false, retry: false });
    const task = makeTask({ target_count: 2, ipfs_definition_hash: "Qm", replicas: 2, requirements: { gpu: "RTX 4090" } });

    const result = await runListTask(db, task, signal());

    expect(requestReservation).toHaveBeenCalledExactlyOnceWith(
      { key: task._id.toHexString(), requirements: { gpu: "RTX 4090" }, count: 2, ttlSeconds: 900 },
      expect.any(AbortSignal)
    );
    // From the post on, its jobs can land unseen: marked before the worker is spawned.
    expect(tasksUpdateOne).toHaveBeenLastCalledWith({ _id: task._id }, { $set: { assign_posted_at: expect.any(Date) } });
    expect(order.slice(-2)).toEqual(["persist", "spawn"]);
    expect(spawnedNodes()).toEqual([
      [
        { node: "n1", market: "m", timeout: 3600 },
        { node: "n2", market: "m", timeout: 3600 },
      ],
    ]);
    expect(result.outcome).toBe("COMPLETED");
  });

  it("on reclaim within the hold, hands the worker the whole hold again (same key, same payload), not just the unused nodes", async () => {
    // One unit already confirmed: reconcile tops up the one-job shortfall from unit 1.
    reconcileUnits.mockImplementation(async ({ makeWorker }: { makeWorker: (count: number, startUnit: number) => unknown }) => {
      await makeWorker(1, 1);
      return { confirmed: 2, errored: 0, aborted: false, retry: false };
    });
    const task = makeTask({
      target_count: 2,
      ipfs_definition_hash: "Qm",
      replicas: 2,
      reservation: {
        expiresAt: inAMinute(),
        nodes: [
          { node: "n1", market: "m" },
          { node: "n2", market: "m" },
        ],
      },
      transactions: [{ unit: 0, signature: "tx-1", lastValidBlockHeight: 0, status: "CONFIRMED", jobs: ["job-1"], nodes: ["n1"], markets: ["m"] }],
    });

    const result = await runListTask(db, task, signal());

    expect(requestReservation).not.toHaveBeenCalled();
    expect(spawnedNodes()).toEqual([
      [
        { node: "n1", market: "m", timeout: 3600 },
        { node: "n2", market: "m", timeout: 3600 },
      ],
    ]);
    expect(result.outcome).toBe("COMPLETED");
  });
});

describe("runListTask queue listing (deployment with a market)", () => {
  it("lists straight into the deployment's market: no request, no node, no funds check", async () => {
    reconcileFresh({ confirmed: 2, errored: 0, aborted: false, retry: false });
    const task = makeTask({ target_count: 2, ipfs_definition_hash: "QmFrozen", timeout_seconds: 3600, replicas: 2, market: "m", requirements: null });

    const result = await runListTask(db, task, signal());

    expect(requestReservation).not.toHaveBeenCalled();
    expect(checkListFunds).not.toHaveBeenCalled();
    expect(tasksUpdateOne).not.toHaveBeenCalled();
    expect(spawnedWorkerData()).toEqual([
      expect.objectContaining({ ipfs_definition_hash: "QmFrozen", timeoutSeconds: 3600, count: 2, startUnit: 0, target: 2 }),
    ]);
    expect(spawnedWorkerData()[0]).not.toHaveProperty("nodes");
    expect(eventTypes()).toEqual([]);
    expect(scheduleTask).not.toHaveBeenCalled();
    expect(onListExit).toHaveBeenCalledWith(task);
    expect(result).toEqual({ outcome: "COMPLETED", successCount: 2 });
  });

  it("tops up a reclaimed task from the unit reconcile asks for, with the frozen target", async () => {
    reconcileUnits.mockImplementation(async ({ makeWorker }: { makeWorker: (count: number, startUnit: number) => unknown }) => {
      await makeWorker(1, 2); // two units resumed and confirmed, one short
      return { confirmed: 3, errored: 0, aborted: false, retry: false };
    });
    const task = makeTask({ target_count: 3, ipfs_definition_hash: "Qm", replicas: 3, market: "m" });

    const result = await runListTask(db, task, signal());

    expect(spawnedWorkerData()).toEqual([expect.objectContaining({ count: 1, startUnit: 2, target: 3 })]);
    expect(scheduleTask).not.toHaveBeenCalled(); // reconcile owns the shortfall; nothing is handed off
    expect(result).toEqual({ outcome: "COMPLETED", successCount: 3 });
  });

  it.each([
    { reason: "no market: only host-manager can pick it", market: null, requirements: { name: "RTX 4090" } },
    { reason: "a market with requirements: its queue would ignore them", market: "m", requirements: { name: "RTX 4090" } },
  ])("reserves for $reason", async ({ market, requirements }) => {
    requestReservation.mockResolvedValue(fulfilled([{ nodeAddress: "n1", market: market ?? "m-cheapest" }]));
    reconcileFresh({ confirmed: 1, errored: 0, aborted: false, retry: false });
    const task = makeTask({ target_count: 1, ipfs_definition_hash: "Qm", replicas: 1, market, requirements });
    await expect(runListTask(db, task, signal())).resolves.toMatchObject({ outcome: "COMPLETED" });
    expect(requestReservation).toHaveBeenCalledExactlyOnceWith(
      { key: task._id.toHexString(), ...(market && { market }), requirements, count: 1, ttlSeconds: 900 },
      expect.any(AbortSignal)
    );
    expect(spawnedNodes()).toEqual([[{ node: "n1", market: market ?? "m-cheapest", timeout: 3600 }]]);
  });

  it("a handled error retries with the cooldown, as any LIST", async () => {
    reconcileUnits.mockImplementation(
      async ({ makeWorker, handlers }: { makeWorker: (c: number, s: number) => unknown; handlers: { onError: (u: number, e: string) => void } }) => {
        await makeWorker(1, 0);
        await handlers.onError(0, "Transaction simulation failed");
        return { confirmed: 0, errored: 1, aborted: false, retry: false };
      }
    );
    const task = makeTask({ target_count: 1, ipfs_definition_hash: "Qm", replicas: 1, market: "m" });

    const result = await runListTask(db, task, signal());

    expect(result.outcome).toBe("RETRY");
    expect(scheduleTask).not.toHaveBeenCalled();
  });

  it("once no longer wanted, self-custody signs nothing", async () => {
    checkTaskWanted.mockResolvedValue(false);
    reconcileFresh();
    const task = makeTask({ target_count: 2, ipfs_definition_hash: "Qm", replicas: 2, market: "m" });

    const result = await runListTask(db, task, signal());

    expect(VaultWorker).not.toHaveBeenCalled();
    expect(result).toEqual({ outcome: "COMPLETED", successCount: 0 });
  });

  describe("API-key path", () => {
    beforeEach(() => {
      vaultKey.value = "nos_api_key";
    });

    it("marks the batch as posted before the worker sends it", async () => {
      reconcileFresh({ confirmed: 2, errored: 0, aborted: false, retry: false });
      const task = makeTask({ target_count: 2, ipfs_definition_hash: "Qm", timeout_seconds: 3600, replicas: 2, market: "m" });

      const result = await runListTask(db, task, signal());

      expect(requestReservation).not.toHaveBeenCalled();
      expect(tasksUpdateOne).toHaveBeenCalledExactlyOnceWith({ _id: task._id }, { $set: { assign_posted_at: expect.any(Date) } });
      expect(order).toEqual(["persist", "spawn"]);
      expect(spawnedWorkerData()).toEqual([expect.objectContaining({ count: 2, startUnit: 0, target: 2, timeoutSeconds: 3600 })]);
      expect(result.outcome).toBe("COMPLETED");
    });

    it("does not mark a batch twice on reclaim", async () => {
      reconcileFresh({ confirmed: 2, errored: 0, aborted: false, retry: false });
      const task = makeTask({ target_count: 2, ipfs_definition_hash: "Qm", timeout_seconds: 3600, replicas: 2, market: "m", assign_posted_at: new Date() });

      await runListTask(db, task, signal());

      expect(tasksUpdateOne).not.toHaveBeenCalled();
      expect(VaultWorker).toHaveBeenCalledOnce();
    });

    it("clamps queue listing timeout to the market's on-chain jobTimeout and freezes it on the task", async () => {
      getMarketJobTimeout.mockResolvedValueOnce(1800);
      reconcileFresh({ confirmed: 1, errored: 0, aborted: false, retry: false });
      const task = makeTask({ target_count: 1, ipfs_definition_hash: "Qm", replicas: 1, market: "m", timeout: 120 });

      const result = await runListTask(db, task, signal());

      expect(tasksUpdateOne).toHaveBeenCalledWith({ _id: task._id }, { $set: { timeout_seconds: 1800 } });
      expect(spawnedWorkerData()).toEqual([expect.objectContaining({ timeoutSeconds: 1800 })]);
      expect(result.outcome).toBe("COMPLETED");
    });

    it("uses the market's on-chain jobTimeout when deployment timeout is omitted", async () => {
      getMarketJobTimeout.mockResolvedValueOnce(2400);
      reconcileFresh({ confirmed: 1, errored: 0, aborted: false, retry: false });
      const task = makeTask({ target_count: 1, ipfs_definition_hash: "Qm", replicas: 1, market: "m", timeout: undefined });

      const result = await runListTask(db, task, signal());

      expect(tasksUpdateOne).toHaveBeenCalledWith({ _id: task._id }, { $set: { timeout_seconds: 2400 } });
      expect(spawnedWorkerData()).toEqual([expect.objectContaining({ timeoutSeconds: 2400 })]);
      expect(result.outcome).toBe("COMPLETED");
    });

    it("once no longer wanted, re-sends the batch it posted (same key, same target) to record what landed", async () => {
      checkTaskWanted.mockResolvedValue(false);
      reconcileFresh({ confirmed: 2, errored: 0, aborted: false, retry: false });
      const task = makeTask({ target_count: 2, ipfs_definition_hash: "Qm", replicas: 2, market: "m", assign_posted_at: new Date() });

      const result = await runListTask(db, task, signal());

      expect(spawnedWorkerData()).toEqual([expect.objectContaining({ target: 2 })]);
      expect(result).toEqual({ outcome: "COMPLETED", successCount: 2 });
    });

    it("once no longer wanted, sends nothing when it never posted a batch", async () => {
      checkTaskWanted.mockResolvedValue(false);
      reconcileFresh();
      const task = makeTask({ target_count: 2, ipfs_definition_hash: "Qm", replicas: 2, market: "m" });

      await runListTask(db, task, signal());

      expect(VaultWorker).not.toHaveBeenCalled();
      expect(tasksUpdateOne).not.toHaveBeenCalled();
    });
  });
});
