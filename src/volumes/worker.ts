import { parentPort, workerData } from "worker_threads";

import type { NodeJobVolumes, NosanaClient } from "@nosana/kit";

import { prepareWorker, workerErrorFormatter } from "../worker/Worker.js";
import {
  mountVolumeOnJob,
  summarizeSyncedVolumes,
  unmountVolumeOnJob,
  type JobVolumeOperationStatus,
  type JobVolumeResult,
  type NodeMountPayload,
  type SyncedVolumeOutcome,
} from "./jobApiClient.js";

export type { JobVolumeOperationStatus, JobVolumeResult, SyncedVolumeOutcome };

export type JobTargetWithPayload = {
  job: string;
  node: string;
  payload: NodeMountPayload;
};

export type VolumesWorkerData =
  | {
      vault: string;
      operation: "mount";
      jobs: JobTargetWithPayload[];
    }
  | {
      vault: string;
      operation: "unmount";
      name: string;
      jobs: Array<{ job: string; node: string }>;
    }
  | {
      vault: string;
      operation: "swap";
      jobs: JobTargetWithPayload[];
    }
  | {
      vault: string;
      operation: "sync";
      payloads: NodeMountPayload[];
      jobs: Array<{ job: string; node: string }>;
    };

export type VolumesWorkerMessage =
  | { event: "PUSHED"; results: JobVolumeResult[] }
  | { event: "ERROR"; error: string };

/** Per-request budget; kept bounded so worst-case sync + conflict reconcile fits within the 120s task lease. */
const NODE_VOLUME_REQUEST_TIMEOUT_MS = 20_000;

async function applyMount(
  volumes: NodeJobVolumes,
  payload: NodeMountPayload,
  job: string,
  node: string
): Promise<JobVolumeResult> {
  const outcome = await mountVolumeOnJob(
    volumes,
    payload,
    AbortSignal.timeout(NODE_VOLUME_REQUEST_TIMEOUT_MS)
  );
  if (!outcome.ok) {
    return { job, node, status: "failed", retryable: outcome.retryable, error: outcome.error };
  }
  return {
    job,
    node,
    status: outcome.alreadyMounted ? "already_mounted" : "mounted",
    mounted: outcome.volume,
  };
}

async function applyUnmount(
  volumes: NodeJobVolumes,
  name: string,
  job: string,
  node: string
): Promise<JobVolumeResult> {
  const outcome = await unmountVolumeOnJob(
    volumes,
    name,
    AbortSignal.timeout(NODE_VOLUME_REQUEST_TIMEOUT_MS)
  );
  if (!outcome.ok) {
    return { job, node, status: "failed", retryable: outcome.retryable, error: outcome.error };
  }
  if (outcome.notMounted) {
    return { job, node, status: "not_mounted" };
  }
  return {
    job,
    node,
    status: "unmounted",
    flushed: outcome.flushed,
    ...(outcome.flushError ? { flushError: outcome.flushError } : {}),
  };
}

async function applySwap(
  volumes: NodeJobVolumes,
  payload: NodeMountPayload,
  job: string,
  node: string
): Promise<JobVolumeResult> {
  const unmounted = await unmountVolumeOnJob(
    volumes,
    payload.name,
    AbortSignal.timeout(NODE_VOLUME_REQUEST_TIMEOUT_MS)
  );
  if (!unmounted.ok) {
    return { job, node, status: "failed", retryable: unmounted.retryable, error: unmounted.error };
  }
  const mounted = await applyMount(volumes, payload, job, node);
  if (!unmounted.notMounted) {
    return {
      ...mounted,
      flushed: unmounted.flushed,
      ...(unmounted.flushError ? { flushError: unmounted.flushError } : {}),
    };
  }
  return mounted;
}

async function syncSingleVolume(
  volumes: NodeJobVolumes,
  payload: NodeMountPayload
): Promise<SyncedVolumeOutcome> {
  const outcome = await mountVolumeOnJob(
    volumes,
    payload,
    AbortSignal.timeout(NODE_VOLUME_REQUEST_TIMEOUT_MS)
  );
  if (outcome.ok) {
    return { name: payload.name, status: outcome.alreadyMounted ? "already_mounted" : "mounted" };
  }
  // Surface 409 config conflicts back to the parent task so it reloads fresh
  // credentials from MongoDB before swapping (avoiding stale-credential rollback).
  return {
    name: payload.name,
    status: "failed",
    retryable: outcome.retryable || outcome.startupPending === true,
    ...(outcome.conflict && { conflict: true }),
    error: outcome.error,
  };
}

/**
 * Syncs all target volumes concurrently so one failing volume never blocks
 * others and total latency stays well within the task lease.
 */
async function applySync(
  volumes: NodeJobVolumes,
  payloads: NodeMountPayload[],
  job: string,
  node: string
): Promise<JobVolumeResult> {
  const results = await Promise.all(
    payloads.map((payload) => syncSingleVolume(volumes, payload))
  );
  return summarizeSyncedVolumes(job, node, results);
}

async function runPerJob<T extends { job: string; node: string }>(
  kit: NosanaClient,
  targets: readonly T[],
  execute: (volumes: NodeJobVolumes, target: T) => Promise<JobVolumeResult>
): Promise<JobVolumeResult[]> {
  return Promise.all(
    targets.map(async (target) => {
      try {
        const { volumes } = await kit.api.jobs.get(target.job);
        return await execute(volumes, target);
      } catch (error) {
        return {
          job: target.job,
          node: target.node,
          status: "failed",
          retryable: true,
          error: workerErrorFormatter(error),
        };
      }
    })
  );
}

/**
 * Applies a deployment volume operation to each target running job through
 * `@nosana/kit`'s `jobs.get(job).volumes` sidecar client, mirroring `src/ssh/worker.ts`.
 */
function runOperation(
  kit: NosanaClient,
  prepared: VolumesWorkerData
): Promise<JobVolumeResult[]> {
  switch (prepared.operation) {
    case "mount":
      return runPerJob(kit, prepared.jobs, (volumes, { job, node, payload }) =>
        applyMount(volumes, payload, job, node)
      );
    case "swap":
      return runPerJob(kit, prepared.jobs, (volumes, { job, node, payload }) =>
        applySwap(volumes, payload, job, node)
      );
    case "unmount":
      return runPerJob(kit, prepared.jobs, (volumes, { job, node }) =>
        applyUnmount(volumes, prepared.name, job, node)
      );
    case "sync":
      return runPerJob(kit, prepared.jobs, (volumes, { job, node }) =>
        applySync(volumes, prepared.payloads, job, node)
      );
  }
}

try {
  const prepared = await prepareWorker<VolumesWorkerData>(workerData);
  const results = await runOperation(prepared.kit, prepared);
  parentPort!.postMessage({ event: "PUSHED", results } satisfies VolumesWorkerMessage);
} catch (error) {
  parentPort!.postMessage({
    event: "ERROR",
    error: workerErrorFormatter(error),
  } satisfies VolumesWorkerMessage);
}
