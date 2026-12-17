import type { Db } from "mongodb";
import type { JobDefinition } from "@nosana/kit";

import { getRepository } from "../../../repositories/index.js";
import { JobState, type OutstandingTasksDocument, type TaskRunResult } from "../../../types/index.js";
import {
  loadDeploymentVolumeEntries,
  pushVolumesToJobs,
  resolveHotMountOps,
  type JobVolumeResult,
  type NodeMountPayload,
  type SyncedVolumeOutcome,
} from "../../../volumes/index.js";
import { workerErrorFormatter } from "../../../worker/Worker.js";

/**
 * Bounded retry budget strictly for `SYNC_VOLUMES`. Reaching this limit logs an
 * event and completes the task instead of letting `abandonInflightExhausted` or
 * `abandonOverCap` put a healthy deployment into `ERROR`, and `SYNC_VOLUMES`
 * never mutates deployment-wide retry state (`next_retry_at` / `INSUFFICIENT_FUNDS`).
 */
export const MAX_SYNC_VOLUMES_RETRIES = 5;
const SYNC_RETRY_BASE_MS = 5_000;

type RepoVolumeCollections = {
  volumes: ReturnType<typeof getRepository<"volumes">>["collection"];
  deployment_volumes: ReturnType<typeof getRepository<"deployment_volumes">>["collection"];
};

/**
 * Ensures every deployment volume not already mounted by `op.args.volumes` is
 * mounted onto a newly running job via its flat Job API (`POST /volumes`).
 * Never throws into the queue consumer: worker/decrypt errors share the same
 * bounded retry budget so a best-effort sync cannot mark a deployment ERROR.
 */
export async function runSyncVolumesTask(
  _db: Db,
  task: OutstandingTasksDocument,
  signal: AbortSignal
): Promise<TaskRunResult> {
  const { deployment } = task;
  const target = task.jobs.find(
    (entry) => entry.job === task.job && entry.state === JobState.RUNNING && entry.node
  );
  if (!target?.node) return { outcome: "COMPLETED", successCount: 0 };

  const volumeCollections: RepoVolumeCollections = {
    volumes: getRepository("volumes").collection,
    deployment_volumes: getRepository("deployment_volumes").collection,
  };

  try {
    const attached = await loadDeploymentVolumeEntries(volumeCollections, deployment.id);
    if (attached.length === 0) return { outcome: "COMPLETED", successCount: 0 };

    const revision = await getRepository("revisions").collection.findOne(
      { deployment: deployment.id, revision: target.revision ?? deployment.active_revision },
      { projection: { job_definition: 1 } }
    );

    const payloads = buildSyncPayloads(attached, revision?.job_definition);
    if (payloads.length === 0) return { outcome: "COMPLETED", successCount: 0 };

    const results = await pushVolumesToJobs(
      {
        vault: deployment.vault.vault_key,
        operation: "sync",
        payloads,
        jobs: [{ job: target.job, node: target.node }],
      },
      signal
    );
    if (!results) return { outcome: "ABORTED", successCount: 0 };

    const reconciled = await reconcileAfterSync({
      volumeCollections,
      deploymentId: deployment.id,
      vaultKey: deployment.vault.vault_key,
      job: target.job,
      node: target.node,
      definition: revision?.job_definition,
      result: results[0],
      signal,
    });
    if (!reconciled) return { outcome: "ABORTED", successCount: 0 };

    return settleSyncOutcome(task, target.job, payloads.length, reconciled);
  } catch (error) {
    return settleUnexpectedError(task, target.job, workerErrorFormatter(error));
  }
}

function buildSyncPayloads(
  attached: Awaited<ReturnType<typeof loadDeploymentVolumeEntries>>,
  definition: JobDefinition | undefined
): NodeMountPayload[] {
  const payloads: NodeMountPayload[] = [];
  for (const entry of attached) {
    const ops = resolveHotMountOps(entry.name, entry.ops, definition);
    if (ops.length === 0) continue;
    payloads.push({ name: entry.name, volume: entry.volume, ops });
  }
  return payloads;
}

/**
 * Reloads the latest DB state once after sync to close two races:
 * 1. Any volume that hit a 409 config conflict is swapped using fresh DB creds
 *    (never rolling back a concurrent `PATCH` to stale credentials).
 * 2. Any volume that was detached mid-sync is unmounted immediately.
 */
async function reconcileAfterSync(params: {
  volumeCollections: RepoVolumeCollections;
  deploymentId: string;
  vaultKey: string;
  job: string;
  node: string;
  definition: JobDefinition | undefined;
  result: JobVolumeResult | undefined;
  signal: AbortSignal;
}): Promise<JobVolumeResult | null> {
  const { volumeCollections, deploymentId, vaultKey, job, node, definition, result, signal } = params;
  const volumes = result?.volumes;
  if (!result || !volumes || volumes.length === 0) return result ?? { job, node, status: "mounted" };

  const mountedNames = volumes
    .filter((v) => v.status === "mounted" || v.status === "already_mounted")
    .map((v) => v.name);
  const conflictNames = volumes.filter((v) => v.conflict === true).map((v) => v.name);
  if (mountedNames.length === 0 && conflictNames.length === 0) return result;

  const fresh = await loadDeploymentVolumeEntries(volumeCollections, deploymentId);
  const freshByName = new Map(fresh.map((entry) => [entry.name, entry]));

  const detached = mountedNames.filter((name) => !freshByName.has(name));
  await Promise.all(
    detached.map((name) =>
      pushVolumesToJobs({ vault: vaultKey, operation: "unmount", name, jobs: [{ job, node }] }, signal).catch(
        () => undefined
      )
    )
  );

  if (conflictNames.length === 0) return result;
  const swappedOutcomes = await swapConflictsWithFreshConfig({
    conflictNames,
    freshByName,
    definition,
    vaultKey,
    job,
    node,
    signal,
  });
  if (!swappedOutcomes) return null;

  return mergeReconciledOutcomes(job, node, volumes, swappedOutcomes);
}

async function swapConflictsWithFreshConfig(params: {
  conflictNames: readonly string[];
  freshByName: ReadonlyMap<string, Awaited<ReturnType<typeof loadDeploymentVolumeEntries>>[number]>;
  definition: JobDefinition | undefined;
  vaultKey: string;
  job: string;
  node: string;
  signal: AbortSignal;
}): Promise<Map<string, SyncedVolumeOutcome> | null> {
  const { conflictNames, freshByName, definition, vaultKey, job, node, signal } = params;
  const outcomes = new Map<string, SyncedVolumeOutcome>();

  const settled = await Promise.all(
    conflictNames.map(async (name): Promise<{ name: string; outcome: SyncedVolumeOutcome } | null> => {
      const entry = freshByName.get(name);
      if (!entry) {
        await pushVolumesToJobs({ vault: vaultKey, operation: "unmount", name, jobs: [{ job, node }] }, signal).catch(
          () => undefined
        );
        return { name, outcome: { name, status: "unmounted" } };
      }
      const ops = resolveHotMountOps(name, entry.ops, definition);
      if (ops.length === 0) return { name, outcome: { name, status: "already_mounted" } };

      const res = await pushVolumesToJobs(
        { vault: vaultKey, operation: "swap", jobs: [{ job, node, payload: { name, volume: entry.volume, ops } }] },
        signal
      );
      if (!res) return null;
      const first = res[0];
      return {
        name,
        outcome: {
          name,
          status: first?.status ?? "failed",
          ...(first?.retryable !== undefined && { retryable: first.retryable }),
          ...(first?.error && { error: first.error }),
        },
      };
    })
  );

  for (const item of settled) {
    if (item === null) return null;
    outcomes.set(item.name, item.outcome);
  }
  return outcomes;
}

function mergeReconciledOutcomes(
  job: string,
  node: string,
  original: readonly SyncedVolumeOutcome[],
  replacements: ReadonlyMap<string, SyncedVolumeOutcome>
): JobVolumeResult {
  const merged = original.map((entry) => replacements.get(entry.name) ?? entry);
  const failures = merged.filter((v) => v.status === "failed");
  if (failures.length > 0) {
    const anyRetryable = failures.some((v) => v.retryable === true);
    const error = failures.map((v) => `${v.name}: ${v.error ?? "failed"}`).join("; ");
    return { job, node, status: "failed", retryable: anyRetryable, error, volumes: merged };
  }
  const anyMounted = merged.some((v) => v.status === "mounted");
  return { job, node, status: anyMounted ? "mounted" : "already_mounted", volumes: merged };
}

async function settleSyncOutcome(
  task: OutstandingTasksDocument,
  job: string,
  totalPayloads: number,
  result: JobVolumeResult | undefined
): Promise<TaskRunResult> {
  const events = getRepository("events").collection;
  const now = new Date();
  const mountedCount = result?.volumes
    ? result.volumes.filter((v) => v.status === "mounted" || v.status === "already_mounted").length
    : result?.status === "failed"
      ? 0
      : totalPayloads;

  if (result?.status === "failed") {
    const retriesSoFar = task.inflight_retries ?? 0;
    const canRetry = result.retryable === true && retriesSoFar < MAX_SYNC_VOLUMES_RETRIES;
    if (canRetry) {
      const retryAfterMs = SYNC_RETRY_BASE_MS * Math.pow(2, retriesSoFar);
      await events.insertOne({
        deploymentId: task.deploymentId,
        category: "Deployment",
        type: "JOB_VOLUMES_SYNC_FAILED",
        message: `Job ${job} mounted ${mountedCount}/${totalPayloads} volume(s), retrying: ${result.error ?? "unknown error"}`,
        created_at: now,
      });
      return { outcome: "RETRY", successCount: mountedCount, retryAfterMs };
    }

    await events.insertOne({
      deploymentId: task.deploymentId,
      category: "Deployment",
      type: "JOB_VOLUMES_SYNC_FAILED",
      message: `Job ${job} mounted ${mountedCount}/${totalPayloads} volume(s); giving up on remaining error(s): ${result.error ?? "unknown error"}`,
      created_at: now,
    });
    return { outcome: "COMPLETED", successCount: mountedCount };
  }

  await events.insertOne({
    deploymentId: task.deploymentId,
    category: "Deployment",
    type: "JOB_VOLUMES_SYNCED",
    message: `Job ${job} mounted ${mountedCount}/${totalPayloads} deployment volume(s).`,
    created_at: now,
  });
  return { outcome: "COMPLETED", successCount: mountedCount > 0 ? 1 : 0 };
}

async function settleUnexpectedError(
  task: OutstandingTasksDocument,
  job: string,
  errorMessage: string
): Promise<TaskRunResult> {
  const events = getRepository("events").collection;
  const now = new Date();
  const retriesSoFar = task.inflight_retries ?? 0;

  if (retriesSoFar < MAX_SYNC_VOLUMES_RETRIES) {
    const retryAfterMs = SYNC_RETRY_BASE_MS * Math.pow(2, retriesSoFar);
    await events.insertOne({
      deploymentId: task.deploymentId,
      category: "Deployment",
      type: "JOB_VOLUMES_SYNC_FAILED",
      message: `Job ${job} volume sync error, retrying: ${errorMessage}`,
      created_at: now,
    });
    return { outcome: "RETRY", successCount: 0, retryAfterMs };
  }

  await events.insertOne({
    deploymentId: task.deploymentId,
    category: "Deployment",
    type: "JOB_VOLUMES_SYNC_FAILED",
    message: `Job ${job} volume sync failed; giving up: ${errorMessage}`,
    created_at: now,
  });
  return { outcome: "COMPLETED", successCount: 0 };
}
