import { describe, it, expect, vi, afterEach } from "vitest";

import { jobRuntimeBaseUrl, mountVolumeOnJob, unmountVolumeOnJob } from "./jobApiClient.js";

const PAYLOAD = {
  name: "datasets",
  volume: {
    type: "s3" as const,
    bucket: "my-bucket/datasets",
    url: "https://r2.example.com",
    IAM: { REGION: "auto", ACCESS_KEY_ID: "ak", SECRET_ACCESS_KEY: "sk" },
  },
  ops: [{ id: "trainer", target: "datasets", readonly: false }],
};

describe("jobApiClient", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("builds flat Job API base URLs without /job/:job prefix", () => {
    expect(jobRuntimeBaseUrl("JobAddr123", "node.k8s.dev.nos.ci")).toBe(
      "https://JobAddr123.node.k8s.dev.nos.ci"
    );
  });

  it("handles 201 mounted and 200 idempotent alreadyMounted responses", async () => {
    const view = {
      name: "datasets",
      type: "s3",
      ops: [{ id: "trainer", target: "datasets", path: "/mnt/nosana/volumes/datasets", readonly: false }],
    };

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ volume: view }), { status: 201 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ volume: view }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const created = await mountVolumeOnJob("https://job.example", "sig", PAYLOAD);
    expect(created).toEqual({ ok: true, alreadyMounted: false, volume: view });
    expect(fetchMock).toHaveBeenCalledWith(
      "https://job.example/volumes",
      expect.objectContaining({
        method: "POST",
        headers: { authorization: "sig", "content-type": "application/json" },
      })
    );

    const idempotent = await mountVolumeOnJob("https://job.example", "sig", PAYLOAD);
    expect(idempotent).toEqual({ ok: true, alreadyMounted: true, volume: view });
  });

  it("classifies 409 job-definition-unset as retryable, 409 config conflict with conflict: true, and 503 provider-unavailable / 501 as non-retryable", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: "Job definition has not been set yet" }), { status: 409 })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: 'Volume "datasets" is already mounted with a different configuration' }), {
          status: 409,
        })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: "Dynamic volume provider is not available" }), { status: 503 })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: "staging unsupported" }), { status: 501 })
      );
    vi.stubGlobal("fetch", fetchMock);

    expect(await mountVolumeOnJob("https://job.example", "sig", PAYLOAD)).toMatchObject({
      ok: false,
      status: 409,
      retryable: true,
      startupPending: true,
    });
    expect(await mountVolumeOnJob("https://job.example", "sig", PAYLOAD)).toMatchObject({
      ok: false,
      status: 409,
      retryable: false,
      conflict: true,
    });
    expect(await mountVolumeOnJob("https://job.example", "sig", PAYLOAD)).toMatchObject({
      ok: false,
      status: 503,
      retryable: false,
    });
    expect(await mountVolumeOnJob("https://job.example", "sig", PAYLOAD)).toMatchObject({
      ok: false,
      status: 501,
      retryable: false,
    });
  });

  it("marks 404 (tunnel/flow not ready) and 400 Unknown operation (placeholder window) as startupPending", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response("404 page not found", { status: 404 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: "Could not find active job" }), { status: 404 })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: 'Unknown operation "trainer"' }), { status: 400 })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: "Invalid volume name" }), { status: 400 })
      );
    vi.stubGlobal("fetch", fetchMock);

    expect(await mountVolumeOnJob("https://job.example", "sig", PAYLOAD)).toMatchObject({
      ok: false,
      status: 404,
      startupPending: true,
    });
    expect(await mountVolumeOnJob("https://job.example", "sig", PAYLOAD)).toMatchObject({
      ok: false,
      status: 404,
      startupPending: true,
    });
    expect(await mountVolumeOnJob("https://job.example", "sig", PAYLOAD)).toMatchObject({
      ok: false,
      status: 400,
      startupPending: true,
    });
    const invalidName = await mountVolumeOnJob("https://job.example", "sig", PAYLOAD);
    expect(invalidName).toMatchObject({ ok: false, status: 400, retryable: false });
    expect("startupPending" in invalidName && invalidName.startupPending).toBeFalsy();
  });

  it("parses unmount flushed/flushError, maps volume 404 to notMounted, and active-job 404 to failure", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ unmounted: true, name: "datasets", flushed: false, flushError: "flush timed out" }),
          { status: 200 }
        )
      )
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: 'Volume "datasets" is not mounted' }), { status: 404 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: "Could not find active job" }), { status: 404 }));
    vi.stubGlobal("fetch", fetchMock);

    const flushed = await unmountVolumeOnJob("https://job.example", "sig", "datasets");
    expect(flushed).toEqual({
      ok: true,
      notMounted: false,
      name: "datasets",
      flushed: false,
      flushError: "flush timed out",
    });

    const missing = await unmountVolumeOnJob("https://job.example", "sig", "datasets");
    expect(missing).toEqual({ ok: true, notMounted: true, name: "datasets" });

    const jobGone = await unmountVolumeOnJob("https://job.example", "sig", "datasets");
    expect(jobGone).toMatchObject({ ok: false, status: 404, retryable: false, error: "Could not find active job" });
  });
});
