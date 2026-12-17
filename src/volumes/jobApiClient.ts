import type { S3VolumeDefinition } from "@nosana/kit";

import type { ResolvedOpMountTarget } from "./resolveOps.js";

/** Public view of an active mounted volume returned by the node's Job API. */
export type NodeMountedVolumeOpView = {
  id: string;
  target: string;
  path: string;
  readonly: boolean;
};

export type NodeMountedVolumeView = {
  name: string;
  type: "s3";
  mountedAt?: string;
  ops: NodeMountedVolumeOpView[];
};

export type NodeMountPayload = {
  name: string;
  volume: S3VolumeDefinition;
  ops: ResolvedOpMountTarget[];
};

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

/** Base URL of a job's flat Job API (`https://<job>.<nodeDomain>`). */
export function jobRuntimeBaseUrl(job: string, nodeDomain: string): string {
  return `https://${job}.${nodeDomain}`;
}

/**
 * Calls `POST /volumes` on the job's flat Job API (`feat/hot-volumes`).
 * `201` = freshly mounted, `200` = idempotently already mounted.
 */
export async function mountVolumeOnJob(
  baseUrl: string,
  authHeader: string,
  payload: NodeMountPayload,
  signal?: AbortSignal
): Promise<NodeMountOutcome> {
  try {
    const response = await fetch(`${baseUrl}/volumes`, {
      method: "POST",
      headers: {
        authorization: authHeader,
        "content-type": "application/json",
      },
      body: JSON.stringify(payload),
      signal,
    });

    const parsed = await safeJson(response);
    if (response.status === 200 || response.status === 201) {
      return {
        ok: true,
        alreadyMounted: response.status === 200,
        volume: parsed.volume as NodeMountedVolumeView,
      };
    }

    const message = extractErrorMessage(parsed, response.status);
    const conflict = response.status === 409 && !isJobDefinitionUnsetMessage(message);
    const startupPending = isStartupPendingMountResponse(response.status, message);
    return {
      ok: false,
      status: response.status,
      retryable: isRetryableMountStatus(response.status, message),
      ...(startupPending && { startupPending: true }),
      ...(conflict && { conflict: true }),
      error: message,
    };
  } catch (error) {
    return {
      ok: false,
      retryable: true,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Calls `DELETE /volumes/:name` on the job's flat Job API (`feat/hot-volumes`).
 * Distinguishes `404` "active job not found" (failure) from "volume not mounted" (`notMounted: true`).
 */
export async function unmountVolumeOnJob(
  baseUrl: string,
  authHeader: string,
  name: string,
  signal?: AbortSignal
): Promise<NodeUnmountOutcome> {
  try {
    const response = await fetch(`${baseUrl}/volumes/${encodeURIComponent(name)}`, {
      method: "DELETE",
      headers: { authorization: authHeader },
      signal,
    });

    const parsed = await safeJson(response);
    if (response.ok) {
      return {
        ok: true,
        notMounted: false,
        name: typeof parsed.name === "string" ? parsed.name : name,
        flushed: Boolean(parsed.flushed),
        ...(typeof parsed.flushError === "string" ? { flushError: parsed.flushError } : {}),
      };
    }

    const message = extractErrorMessage(parsed, response.status);
    if (response.status === 404 && !isActiveJobMissingMessage(message)) {
      return { ok: true, notMounted: true, name };
    }

    return {
      ok: false,
      status: response.status,
      retryable: isRetryableUnmountStatus(response.status, message),
      error: message,
    };
  } catch (error) {
    return {
      ok: false,
      retryable: true,
      error: error instanceof Error ? error.message : String(error),
    };
  }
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

async function safeJson(response: Response): Promise<Record<string, unknown>> {
  try {
    const value = await response.json();
    return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function extractErrorMessage(body: Record<string, unknown>, status: number): string {
  if (typeof body.error === "string" && body.error.length > 0) return body.error;
  if (typeof body.message === "string" && body.message.length > 0) return body.message;
  return `Job API returned HTTP ${status}`;
}
