import { describe, it, expect, vi } from "vitest";
import type { NodeJobVolumes, NosanaApiError } from "@nosana/kit";

import { mountVolumeOnJob, unmountVolumeOnJob } from "./jobApiClient.js";

const PAYLOAD = {
  name: "datasets",
  volume: {
    type: "s3" as const,
    bucket: "my-bucket/datasets",
    url: "https://r2.example.com",
    IAM: { REGION: "auto", ACCESS_KEY_ID: "ak", SECRET_ACCESS_KEY: "sk" },
  },
  ops: [{ id: "trainer", target: "/mnt/nosana/volumes/datasets", readonly: false }],
};

function apiError(statusCode: number, message: string, code?: string): NosanaApiError {
  const err = new Error(message) as NosanaApiError;
  err.statusCode = statusCode;
  if (code) err.code = code;
  return err;
}

function mockVolumes(overrides: Partial<NodeJobVolumes> = {}): NodeJobVolumes {
  return {
    list: vi.fn(),
    mount: vi.fn(),
    unmount: vi.fn(),
    ...overrides,
  };
}

describe("jobApiClient", () => {
  it("handles 201 mounted and 200 idempotent alreadyMounted results from kit", async () => {
    const view = {
      name: "datasets",
      type: "s3" as const,
      ops: [{ id: "trainer", target: "/mnt/nosana/volumes/datasets", readonly: false }],
    };
    const mount = vi
      .fn()
      .mockResolvedValueOnce({ volume: view, alreadyMounted: false })
      .mockResolvedValueOnce({ volume: view, alreadyMounted: true });
    const volumes = mockVolumes({ mount });
    const signal = new AbortController().signal;

    const created = await mountVolumeOnJob(volumes, PAYLOAD, signal);
    expect(created).toEqual({ ok: true, alreadyMounted: false, volume: view });
    expect(mount).toHaveBeenCalledWith(PAYLOAD, { signal });

    const idempotent = await mountVolumeOnJob(volumes, PAYLOAD);
    expect(idempotent).toEqual({ ok: true, alreadyMounted: true, volume: view });
  });

  it("turns node refusals and transport errors into failed outcomes carrying the node's message", async () => {
    const volumes = mockVolumes({
      mount: vi
        .fn()
        .mockRejectedValueOnce(
          apiError(409, 'Failed to mount job volume: Volume "datasets" is already mounted with a different configuration')
        )
        .mockRejectedValueOnce(new TypeError("fetch failed")),
      unmount: vi.fn().mockRejectedValue(new Error("The operation was aborted due to timeout")),
    });

    expect(await mountVolumeOnJob(volumes, PAYLOAD)).toEqual({
      ok: false,
      status: 409,
      error: 'Failed to mount job volume: Volume "datasets" is already mounted with a different configuration',
    });
    expect(await mountVolumeOnJob(volumes, PAYLOAD)).toEqual({ ok: false, error: "fetch failed" });
    expect(await unmountVolumeOnJob(volumes, "datasets")).toEqual({
      ok: false,
      error: "The operation was aborted due to timeout",
    });
  });

  it("parses unmount flushed/flushError, maps volume 404 to notMounted, and active-job 404 to failure", async () => {
    const unmount = vi
      .fn()
      .mockResolvedValueOnce({
        unmounted: true as const,
        name: "datasets",
        flushed: false,
        flushError: "flush timed out",
      })
      .mockRejectedValueOnce(apiError(404, 'Failed to unmount job volume: Volume "datasets" is not mounted'))
      .mockRejectedValueOnce(apiError(404, "Failed to unmount job volume: Could not find active job"))
      .mockRejectedValueOnce(
        apiError(
          503,
          "Dynamic job volumes unavailable: job runtime sidecar is not available on this node",
          "JOB_RUNTIME_UNAVAILABLE"
        )
      );
    const volumes = mockVolumes({ unmount });

    const flushed = await unmountVolumeOnJob(volumes, "datasets");
    expect(flushed).toEqual({
      ok: true,
      notMounted: false,
      name: "datasets",
      flushed: false,
      flushError: "flush timed out",
    });

    const missing = await unmountVolumeOnJob(volumes, "datasets");
    expect(missing).toEqual({ ok: true, notMounted: true, name: "datasets" });

    const jobGone = await unmountVolumeOnJob(volumes, "datasets");
    expect(jobGone).toEqual({
      ok: false,
      status: 404,
      error: "Failed to unmount job volume: Could not find active job",
    });

    const sidecarDown = await unmountVolumeOnJob(volumes, "datasets");
    expect(sidecarDown).toMatchObject({ ok: false, status: 503 });
  });
});
