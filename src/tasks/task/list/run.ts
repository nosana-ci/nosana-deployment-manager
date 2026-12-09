import type { Db } from "mongodb";

import { VaultWorker } from "../../../worker/Worker.js";
import { decryptWithKey } from "../../../vault/decrypt.js";
import { getRepository } from "../../../repositories/index.js";
import { reconcileUnits, OrchestrateHandlers } from "../../execution/orchestrate/index.js";
import { scheduleTask } from "../../scheduleTask.js";
import { checkTaskWanted } from "../../queue/wanted/index.js";
import { retryCooldownMs } from "../../utils/cooldown.js";
import { onListConfirmed, onListError, onListExit } from "./events/index.js";
import { freezeListPlan } from "./freezeListPlan.js";
import { reserveListNodes, type ReserveOutcome } from "./reserve.js";
import { resolveQueueListTimeout } from "./timeout/resolveQueueListTimeout.js";
import { resolveReservationNodeTimeouts } from "./timeout/resolveReservationNodeTimeouts.js";
import {
  RetrySignal,
  applyRetryState,
  archiveBannedOwner,
  clearRetryState,
  retryDelayMs,
  shouldRetry,
} from "../retry/index.js";

import {
  DeploymentCollection,
  DeploymentStatus,
  EventsCollection,
  OutstandingTasksDocument,
  ReservedNode,
  TaskRunResult,
  TaskType,
  WorkerData,
} from "../../../types/index.js";

export async function runListTask(
  db: Db,
  claimed: OutstandingTasksDocument,
  signal: AbortSignal
): Promise<TaskRunResult> {
  const tasks = getRepository("tasks").collection;
  const jobs = getRepository("jobs").collection;
  const events = getRepository("events").collection;
  const deployments = getRepository("deployments").collection;

  const task = await freezeListPlan(tasks, claimed);

  let retrySignal: RetrySignal | undefined;
  const setRetrySignal = (signal: RetrySignal) => {
    retrySignal = signal;
  };
  const handlers: OrchestrateHandlers = {
    onConfirmed: (_unit, signature, job, _run, reserved) =>
      job ? onListConfirmed(jobs, events, task, signature, job, reserved) : undefined,
    onError: (_unit, error, signature) => onListError(events, task, error, setRetrySignal, signature),
  };

  // Both vault types post by assigning reserved nodes: self-custody signs the
  // assigns itself, an API-key vault has client-manager assign them (one key
  // decrypt here: the worker decrypts again to sign).
  const useNosanaApiKey = decryptWithKey(task.deployment.vault.vault_key).startsWith("nos_");

  // A deployment that names its market and has no requirements lists straight
  // into that market's queue: no host-manager request, no node, no hold.
  const listIntoQueue = task.deployment.market !== null && task.deployment.requirements === null;

  const spawnWorker = (nodes: ReservedNode[], startUnit: number) =>
    new VaultWorker<WorkerData>("../tasks/task/list/worker.js", {
      workerData: {
        task,
        taskId: task._id.toHexString(),
        vault: task.deployment.vault.vault_key,
        ipfs_definition_hash: task.ipfs_definition_hash,
        count: nodes.length,
        startUnit,
        nodes,
      },
    });

  // Queue listing: no nodes; the worker lists `count` jobs into the deployment's
  // market from `startUnit`, and the API path sends the whole frozen `target_count`.
  const spawnListWorker = (count: number, startUnit: number, timeoutSeconds: number) =>
    new VaultWorker<WorkerData>("../tasks/task/list/worker.js", {
      workerData: {
        task,
        taskId: task._id.toHexString(),
        vault: task.deployment.vault.vault_key,
        ipfs_definition_hash: task.ipfs_definition_hash,
        timeoutSeconds,
        count,
        startUnit,
        target: task.target_count,
      },
    });

  const drainUnwanted = async (count: number, startUnit: number) => {
    if (!useNosanaApiKey || !task.assign_posted_at) return null;
    if (listIntoQueue) {
      const timeoutSeconds = await resolveQueueListTimeout({ tasks, events, task, apiKey: useNosanaApiKey, setRetrySignal });
      return timeoutSeconds != null ? spawnListWorker(count, startUnit, timeoutSeconds) : null;
    }
    if (
      !task.reservation ||
      !(await resolveReservationNodeTimeouts({
        tasks,
        events,
        task,
        reservation: task.reservation,
        persist: false,
        apiKey: useNosanaApiKey,
        setRetrySignal,
      }))
    ) {
      return null;
    }
    return spawnWorker(task.reservation.nodes, startUnit);
  };

  const listInMarketQueue = async (count: number, startUnit: number) => {
    const timeoutSeconds = await resolveQueueListTimeout({ tasks, events, task, apiKey: useNosanaApiKey, setRetrySignal });
    if (timeoutSeconds == null) return null;
    if (useNosanaApiKey && !task.assign_posted_at) {
      await tasks.updateOne({ _id: task._id }, { $set: { assign_posted_at: new Date() } });
    }
    return spawnListWorker(count, startUnit, timeoutSeconds);
  };

  let reserved: ReserveOutcome | undefined;
  let draining = false;
  const reserveAndSpawn = async (count: number, startUnit: number) => {
    if (!(await checkTaskWanted(task))) {
      draining = true;
      return drainUnwanted(count, startUnit);
    }
    if (listIntoQueue) return listInMarketQueue(count, startUnit);

    const outcome = await reserveListNodes(tasks, events, task, count, signal);
    reserved = outcome;
    if (outcome.kind !== "reserved") return null;
    const timeoutsReady = await resolveReservationNodeTimeouts({
      tasks,
      events,
      task,
      reservation: outcome.reservation,
      persist: true,
      apiKey: useNosanaApiKey,
      setRetrySignal,
    });
    if (!timeoutsReady) return null;
    if (!useNosanaApiKey) return spawnWorker(outcome.nodes, startUnit);
    if (!task.assign_posted_at) {
      await tasks.updateOne({ _id: task._id }, { $set: { assign_posted_at: new Date() } });
    }
    return spawnWorker(outcome.reservation.nodes, startUnit);
  };

  const result = await reconcileUnits({
    tasks,
    taskId: task._id,
    existing: task.transactions ?? [],
    target: task.target_count,
    signal,
    handlers,
    makeWorker: reserveAndSpawn,
  });
  if (result.aborted) return { outcome: "ABORTED", successCount: result.confirmed };
  // A drain ends here: what was in flight is recorded, or still confirming and
  // comes back for it. Nothing is retried, handed off or chained.
  if (draining) {
    return result.retry
      ? { outcome: "RETRY", successCount: result.confirmed, retryAfterMs: result.retryAfterMs }
      : { outcome: "COMPLETED", successCount: result.confirmed };
  }
  // 422 / 404 from host-manager: the deployment's market or requirements can
  // never be reserved, so retrying cannot help.
  if (reserved?.kind === "fatal") {
    await failListDeployment(events, deployments, task, reserved.error);
    return { outcome: "FAILED", successCount: result.confirmed };
  }
  // 503 / no response: retry the same key after the cooldown.
  if (reserved?.kind === "retry") onListError(events, task, reserved.error, setRetrySignal);
  // A negative CM balance means this owner's credits were clawed back for foul
  // play — condemn the whole account (archive every deployment, delist their jobs)
  // rather than retry. Owner-wide, not just this deployment.
  if (retrySignal?.negativeBalance) {
    await archiveBannedOwner(db, task.deployment.owner);
    return { outcome: "FAILED", successCount: result.confirmed };
  }
  // A handled error (or an in-flight wait) reschedules the task with an escalating
  // cooldown instead of flipping the deployment to terminal ERROR — it stays
  // RUNNING while it retries. The errored unit re-signs via reconcile top-up.
  if (shouldRetry(result, retrySignal)) {
    const delayMs = retryDelayMs(task, result, retrySignal);
    await applyRetryState(deployments, task.deploymentId, retrySignal, delayMs);
    return { outcome: "RETRY", successCount: result.confirmed, retryAfterMs: delayMs };
  }
  // No capacity yet is not an error: host-manager holds the request and calls
  // the webhook when nodes appear (which makes the task due at once). Park until
  // the request needs renewing, without the error backoff or the retry caps, so
  // the deployment stays RUNNING however long the market stays empty.
  if (reserved?.kind === "waiting") return { outcome: "PARKED", successCount: result.confirmed };
  // This task's one request is spent: whatever is still missing goes to a new
  // LIST task with a request of its own, at the back of host-manager's queue.
  // Nodes held but no job landed (a tx that never confirmed, e.g. an unfunded
  // vault behind an RPC that skips preflight) backs off too: handing off at once
  // would release the hold and re-reserve the same queue-head node, starving it.
  const missing = task.target_count - result.confirmed;
  if (missing > 0 && (reserved?.kind === "handoff" || reserved?.kind === "reserved")) {
    const backoff = reserved.kind === "handoff" ? reserved.backoff : result.confirmed === 0;
    await handOffShortfall(db, events, task, missing, backoff);
  }

  await onListExit(task);
  if ((task.inflight_retries ?? 0) > 0) await clearRetryState(deployments, task.deploymentId);

  return { outcome: "COMPLETED", successCount: result.confirmed };
}

/** A LIST that can never succeed as configured: surface why and flag the deployment ERROR. */
async function failListDeployment(
  events: EventsCollection,
  deployments: DeploymentCollection,
  task: OutstandingTasksDocument,
  error: string
) {
  await events.insertOne({
    deploymentId: task.deploymentId,
    category: "Deployment",
    type: "JOB_LIST_ERROR",
    message: error,
    created_at: new Date(),
  });
  await deployments.updateOne(
    { id: task.deploymentId, status: { $ne: DeploymentStatus.ARCHIVED } },
    { $set: { status: DeploymentStatus.ERROR } }
  );
}

/**
 * Hand what this LIST still misses to a new LIST task, carrying the job an
 * INFINITE rotation replaces (so it shares that job's fate). Created once per task
 * (`handoff_of`), however often this one is reclaimed, and after the retry
 * cooldown when this task got no node or no job at all, so a chain of lapsed or
 * expired requests, or of held nodes that never got their job, cannot spin.
 */
async function handOffShortfall(
  db: Db,
  events: EventsCollection,
  task: OutstandingTasksDocument,
  missing: number,
  backoff: boolean
) {
  const due = new Date(Date.now() + (backoff ? retryCooldownMs(0, false) : 0));
  const created = await scheduleTask(db, TaskType.LIST, task.deploymentId, task.deployment.status, due, {
    limit: missing,
    job: task.job,
    handoff_of: task._id,
  });
  if (!created) return;
  await events.insertOne({
    deploymentId: task.deploymentId,
    category: "Deployment",
    type: "JOB_RESERVE_SHORTFALL",
    message: `${missing} job(s) still need a node: requested again by a new LIST task`,
    created_at: new Date(),
  });
}
