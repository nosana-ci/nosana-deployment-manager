import { parentPort, workerData } from "worker_threads";

import type { NosanaClient } from "@nosana/kit";

import { getConfig } from "../config/index.js";
import { prepareWorker, signAuthHeader, workerErrorFormatter } from "../worker/Worker.js";
import {
  jobRuntimeBaseUrl,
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
const SIGN_BATCH_SIZE = 100;

async function signJobHeaders(
  kit: NosanaClient,
  useNosanaApiKey: boolean,
  jobs: string[]
): Promise<Map<string, string>> {
  if (!useNosanaApiKey) {
    const signed = await Promise.all(
      jobs.map((job) => signAuthHeader(kit, useNosanaApiKey, job, { includeTime: true }))
    );
    return new Map(jobs.map((job, idx) => [job, signed[idx]]));
  }

  const signed: string[] = [];
  for (let start = 0; start < jobs.length; start += SIGN_BATCH_SIZE) {
    const batch = jobs.slice(start, start + SIGN_BATCH_SIZE);
    signed.push(...(await kit.api.auth.signHeaders(batch, { includeTime: true })));
  }
  return new Map(jobs.map((job, idx) => [job, signed[idx]]));
}

async function applyMount(
  baseUrl: string,
  authHeader: string,
  payload: NodeMountPayload,
  job: string,
  node: string
): Promise<JobVolumeResult> {
  const outcome = await mountVolumeOnJob(
    baseUrl,
    authHeader,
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
  baseUrl: string,
  authHeader: string,
  name: string,
  job: string,
  node: string
): Promise<JobVolumeResult> {
  const outcome = await unmountVolumeOnJob(
    baseUrl,
    authHeader,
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
  baseUrl: string,
  authHeader: string,
  payload: NodeMountPayload,
  job: string,
  node: string
): Promise<JobVolumeResult> {
  const unmounted = await unmountVolumeOnJob(
    baseUrl,
    authHeader,
    payload.name,
    AbortSignal.timeout(NODE_VOLUME_REQUEST_TIMEOUT_MS)
  );
  if (!unmounted.ok) {
    return { job, node, status: "failed", retryable: unmounted.retryable, error: unmounted.error };
  }
  const mounted = await applyMount(baseUrl, authHeader, payload, job, node);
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
  baseUrl: string,
  authHeader: string,
  payload: NodeMountPayload
): Promise<SyncedVolumeOutcome> {
  const outcome = await mountVolumeOnJob(
    baseUrl,
    authHeader,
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
  baseUrl: string,
  authHeader: string,
  payloads: NodeMountPayload[],
  job: string,
  node: string
): Promise<JobVolumeResult> {
  const volumes = await Promise.all(
    payloads.map((payload) => syncSingleVolume(baseUrl, authHeader, payload))
  );
  const failures = volumes.filter((v) => v.status === "failed");
  if (failures.length > 0) {
    const anyRetryable = failures.some((v) => v.retryable === true);
    const error = failures.map((v) => `${v.name}: ${v.error ?? "failed"}`).join("; ");
    return { job, node, status: "failed", retryable: anyRetryable, error, volumes };
  }
  const anyMounted = volumes.some((v) => v.status === "mounted");
  return { job, node, status: anyMounted ? "mounted" : "already_mounted", volumes };
}

async function runOperation(
  prepared: VolumesWorkerData,
  nodeDomain: string,
  headers: Map<string, string>
): Promise<JobVolumeResult[]> {
  if (prepared.operation === "mount" || prepared.operation === "swap") {
    return Promise.all(
      prepared.jobs.map(async ({ job, node, payload }) => {
        try {
          const authHeader = headers.get(job)!;
          const baseUrl = jobRuntimeBaseUrl(job, nodeDomain);
          return prepared.operation === "mount"
            ? await applyMount(baseUrl, authHeader, payload, job, node)
            : await applySwap(baseUrl, authHeader, payload, job, node);
        } catch (error) {
          return { job, node, status: "failed", retryable: true, error: workerErrorFormatter(error) };
        }
      })
    );
  }

  return Promise.all(
    prepared.jobs.map(async ({ job, node }) => {
      try {
        const authHeader = headers.get(job)!;
        const baseUrl = jobRuntimeBaseUrl(job, nodeDomain);
        return prepared.operation === "unmount"
          ? await applyUnmount(baseUrl, authHeader, prepared.name, job, node)
          : await applySync(baseUrl, authHeader, prepared.payloads, job, node);
      } catch (error) {
        return { job, node, status: "failed", retryable: true, error: workerErrorFormatter(error) };
      }
    })
  );
}

try {
  const prepared = await prepareWorker<VolumesWorkerData>(workerData);
  const nodeDomain = getConfig().frps_public_address;
  const headers = await signJobHeaders(
    prepared.kit,
    prepared.useNosanaApiKey,
    prepared.jobs.map(({ job }) => job)
  );
  const results = await runOperation(prepared, nodeDomain, headers);
  parentPort!.postMessage({ event: "PUSHED", results } satisfies VolumesWorkerMessage);
} catch (error) {
  parentPort!.postMessage({
    event: "ERROR",
    error: workerErrorFormatter(error),
  } satisfies VolumesWorkerMessage);
}
