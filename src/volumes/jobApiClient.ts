import {
  isNosanaApiError,
  type NodeJobVolumes,
  type NodeMountedVolume,
  type NodeMountedVolumeOp,
  type NodeMountVolumeRequest,
} from "@nosana/kit";

/** Public view of an active mounted volume returned by the node's Job API. */
export type NodeMountedVolumeOpView = NodeMountedVolumeOp;
export type NodeMountedVolumeView = NodeMountedVolume;
export type NodeMountPayload = NodeMountVolumeRequest;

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

/** Aggregates per-volume sync outcomes into a single per-job `JobVolumeResult`. */
export function summarizeSyncedVolumes(
  job: string,
  node: string,
  outcomes: readonly SyncedVolumeOutcome[]
): JobVolumeResult {
  const volumes = [...outcomes];
  const failures = volumes.filter((v) => v.status === "failed");
  if (failures.length > 0) {
    const anyRetryable = failures.some((v) => v.retryable === true);
    const error = failures.map((v) => `${v.name}: ${v.error ?? "failed"}`).join("; ");
    return { job, node, status: "failed", retryable: anyRetryable, error, volumes };
  }
  const anyMounted = volumes.some((v) => v.status === "mounted");
  return { job, node, status: anyMounted ? "mounted" : "already_mounted", volumes };
}

export type NodeMountOutcome =
  | { ok: true; alreadyMounted: boolean; volume: NodeMountedVolumeView }
  | {
      ok: false;
      status?: number;
      retryable: boolean;
      /** True while a newly started job's tunnel, flow, or confidential definition is still initializing. */
      startupPending?: boolean;
      conflict?: boolean;
      error: string;
    };

export type NodeUnmountOutcome =
  | { ok: true; notMounted: false; name: string; flushed: boolean; flushError?: string }
  | { ok: true; notMounted: true; name: string }
  | { ok: false; status?: number; retryable: boolean; error: string };

const JOB_RUNTIME_UNAVAILABLE_CODE = "JOB_RUNTIME_UNAVAILABLE";

/**
 * Calls `job.volumes.mount` (`POST /volumes`) via `@nosana/kit` and classifies
 * HTTP and transport failures for retry, startup-race, and conflict handling.
 */
export async function mountVolumeOnJob(
  volumes: NodeJobVolumes,
  payload: NodeMountPayload,
  signal?: AbortSignal
): Promise<NodeMountOutcome> {
  try {
    const { volume, alreadyMounted } = await volumes.mount(payload, { signal });
    return { ok: true, alreadyMounted, volume };
  } catch (error) {
    if (!isNosanaApiError(error)) {
      return { ok: false, retryable: true, error: errorMessage(error) };
    }

    const status = error.statusCode;
    const message = error.message;
    const sidecarUnavailable = error.code === JOB_RUNTIME_UNAVAILABLE_CODE;
    const conflict = status === 409 && !isJobDefinitionUnsetMessage(message);
    const startupPending = sidecarUnavailable || isStartupPendingMountResponse(status, message);

    return {
      ok: false,
      status,
      retryable: sidecarUnavailable || isRetryableMountStatus(status, message),
      ...(startupPending && { startupPending: true }),
      ...(conflict && { conflict: true }),
      error: message,
    };
  }
}

/**
 * Calls `job.volumes.unmount` (`DELETE /volumes/:name`) via `@nosana/kit`.
 * Distinguishes `404` "active job not found" (failure) from "volume not mounted" (`notMounted: true`).
 */
export async function unmountVolumeOnJob(
  volumes: NodeJobVolumes,
  name: string,
  signal?: AbortSignal
): Promise<NodeUnmountOutcome> {
  try {
    const result = await volumes.unmount(name, { signal });
    return {
      ok: true,
      notMounted: false,
      name: result.name,
      flushed: result.flushed,
      ...(result.flushError ? { flushError: result.flushError } : {}),
    };
  } catch (error) {
    if (!isNosanaApiError(error)) {
      return { ok: false, retryable: true, error: errorMessage(error) };
    }

    const status = error.statusCode;
    const message = error.message;
    if (status === 404 && !isActiveJobMissingMessage(message)) {
      return { ok: true, notMounted: true, name };
    }

    const sidecarUnavailable = error.code === JOB_RUNTIME_UNAVAILABLE_CODE;
    return {
      ok: false,
      status,
      retryable: sidecarUnavailable || isRetryableUnmountStatus(status, message),
      error: message,
    };
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isJobDefinitionUnsetMessage(message: string): boolean {
  return message.toLowerCase().includes("job definition has not been set");
}

function isProviderUnavailableMessage(message: string): boolean {
  return message.toLowerCase().includes("dynamic volume provider is not available");
}

function isActiveJobMissingMessage(message: string): boolean {
  return message.toLowerCase().includes("could not find active job");
}

function isUnknownOperationMessage(message: string): boolean {
  return message.toLowerCase().includes("unknown operation");
}

/**
 * Startup race window on newly RUNNING confidential jobs:
 * - sidecar liveness probe fails before FRPS tunnel is registered (`JOB_RUNTIME_UNAVAILABLE`)
 * - FRPS returns 404 before the sidecar's tunnel is registered
 * - sidecar returns 404 "Could not find active job" before flow init
 * - sidecar returns 400 "Unknown operation" while holding the empty confidential placeholder
 * - sidecar returns 409 "Job definition has not been set yet" before definition arrives
 */
function isStartupPendingMountResponse(status: number, message: string): boolean {
  if (status === 404) return true;
  if (status === 400) return isUnknownOperationMessage(message);
  if (status === 409) return isJobDefinitionUnsetMessage(message);
  return false;
}

function isRetryableMountStatus(status: number, message: string): boolean {
  if (status === 409) return isJobDefinitionUnsetMessage(message);
  if (status === 503) return !isProviderUnavailableMessage(message);
  return status === 408 || status === 502 || status === 504;
}

function isRetryableUnmountStatus(status: number, message: string): boolean {
  if (status === 503) return !isProviderUnavailableMessage(message);
  return status === 408 || status === 502 || status === 504;
}
