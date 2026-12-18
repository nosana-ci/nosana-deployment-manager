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

export type JobVolumeResult = {
  job: string;
  node: string;
  status: JobVolumeOperationStatus;
  mounted?: NodeMountedVolumeView;
  flushed?: boolean;
  flushError?: string;
  error?: string;
};

export type NodeMountOutcome =
  | { ok: true; alreadyMounted: boolean; volume: NodeMountedVolumeView }
  | { ok: false; status?: number; error: string };

export type NodeUnmountOutcome =
  | { ok: true; notMounted: false; name: string; flushed: boolean; flushError?: string }
  | { ok: true; notMounted: true; name: string }
  | { ok: false; status?: number; error: string };

/**
 * Calls `job.volumes.mount` (`POST /volumes`) via `@nosana/kit`, turning
 * HTTP and transport failures into a failed outcome.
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
    if (!isNosanaApiError(error)) return { ok: false, error: errorMessage(error) };
    return { ok: false, status: error.statusCode, error: error.message };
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
    if (!isNosanaApiError(error)) return { ok: false, error: errorMessage(error) };

    const status = error.statusCode;
    if (status === 404 && !isActiveJobMissingMessage(error.message)) {
      return { ok: true, notMounted: true, name };
    }
    return { ok: false, status, error: error.message };
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isActiveJobMissingMessage(message: string): boolean {
  return message.toLowerCase().includes("could not find active job");
}
