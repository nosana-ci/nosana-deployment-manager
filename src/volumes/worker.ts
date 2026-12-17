import { parentPort, workerData } from "worker_threads";

import type { NodeJobVolumes, NosanaClient } from "@nosana/kit";

import { prepareWorker, workerErrorFormatter } from "../worker/Worker.js";
import {
  mountVolumeOnJob,
  unmountVolumeOnJob,
  type NodeMountPayload,
  type NodeMountedVolumeView,
} from "./jobApiClient.js";

export type JobVolumeOperationStatus =
  | "mounted"
  | "already_mounted"
  | "unmounted"
  | "not_mounted"
  | "failed";

export type SyncedVolumeOutcome = {
  name: string;
  status: JobVolumeOperationStatus;
  retryable?: boolean;
  conflict?: boolean;
  error?: string;
};

export type JobVolumeResult = {
  job: string;
  node: string;
  status: JobVolumeOperationStatus;
  mounted?: NodeMountedVolumeView;
  flushed?: boolean;
  flushError?: string;
  retryable?: boolean;
  error?: string;
  /** Per-volume breakdown returned by `"sync"` operations. */
  volumes?: SyncedVolumeOutcome[];
};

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
  const failures = results.filter((v) => v.status === "failed");
  if (failures.length > 0) {
    const anyRetryable = failures.some((v) => v.retryable === true);
    const error = failures.map((v) => `${v.name}: ${v.error ?? "failed"}`).join("; ");
    return { job, node, status: "failed", retryable: anyRetryable, error, volumes: results };
  }
  const anyMounted = results.some((v) => v.status === "mounted");
  return { job, node, status: anyMounted ? "mounted" : "already_mounted", volumes: results };
}

/**
 * Applies a deployment volume operation to each target running job through
 * `@nosana/kit`'s `jobs.get(job).volumes` sidecar client, mirroring `src/ssh/worker.ts`.
 */
async function runOperation(
  kit: NosanaClient,
  prepared: VolumesWorkerData
): Promise<JobVolumeResult[]> {
  if (prepared.operation === "mount" || prepared.operation === "swap") {
    return Promise.all(
      prepared.jobs.map(async ({ job, node, payload }) => {
        try {
          const { volumes } = await kit.api.jobs.get(job);
          return prepared.operation === "mount"
            ? await applyMount(volumes, payload, job, node)
            : await applySwap(volumes, payload, job, node);
        } catch (error) {
          return { job, node, status: "failed", retryable: true, error: workerErrorFormatter(error) };
        }
      })
    );
  }

  return Promise.all(
    prepared.jobs.map(async ({ job, node }) => {
      try {
        const { volumes } = await kit.api.jobs.get(job);
        return prepared.operation === "unmount"
          ? await applyUnmount(volumes, prepared.name, job, node)
          : await applySync(volumes, prepared.payloads, job, node);
      } catch (error) {
        return { job, node, status: "failed", retryable: true, error: workerErrorFormatter(error) };
      }
    })
  );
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
