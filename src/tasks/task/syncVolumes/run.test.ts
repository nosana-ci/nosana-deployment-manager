import { EventEmitter } from "node:events";

import { describe, it, expect, vi, beforeEach } from "vitest";
import { ObjectId, type Db } from "mongodb";

import { JobState, VolumeProvider, VolumeType, type OutstandingTasksDocument } from "../../../types/index.js";
import type { JobVolumeResult, VolumesWorkerMessage } from "../../../volumes/worker.js";

const revisionsFindOne = vi.fn();
const eventsInsertOne = vi.fn();
const deploymentsUpdateOne = vi.fn();
const deploymentVolumesFind = vi.fn();
const volumesFind = vi.fn();
const spawned: { data: unknown; worker: EventEmitter & { terminate: () => Promise<number> } }[] = [];
let reply: VolumesWorkerMessage | null = null;

vi.mock("../../../worker/Worker.js", () => ({
  VaultWorker: vi.fn(function (_file: string | URL, { workerData }: { workerData: unknown }) {
    const worker = Object.assign(new EventEmitter(), { terminate: vi.fn(async () => 0) });
    spawned.push({ data: workerData, worker });
    if (reply) {
      const message = reply;
      setImmediate(() => worker.emit("message", message));
    }
    return worker;
  }),
  workerErrorFormatter: (error: unknown) => (error instanceof Error ? error.message : String(error)),
}));

vi.mock("../../../repositories/index.js", () => ({
  getRepository: (name: string) => ({
    collection: {
      revisions: { findOne: (...a: unknown[]) => revisionsFindOne(...a) },
      events: { insertOne: (...a: unknown[]) => eventsInsertOne(...a) },
      deployments: { updateOne: (...a: unknown[]) => deploymentsUpdateOne(...a) },
      deployment_volumes: { find: (...a: unknown[]) => deploymentVolumesFind(...a) },
      volumes: { find: (...a: unknown[]) => volumesFind(...a) },
    }[name],
  }),
}));

import { MAX_SYNC_VOLUMES_RETRIES, runSyncVolumesTask } from "./run.js";

const db = {} as Db;
const signal = () => new AbortController().signal;

const definition = {
  version: "0.1",
  ops: [
    {
      type: "container/run",
      id: "trainer",
      args: { image: "img", volumes: [{ name: "static-mounted", dest: "/data" }] },
    },
  ],
};

function makeTask(over: Partial<OutstandingTasksDocument> = {}): OutstandingTasksDocument {
  return {
    _id: new ObjectId(),
    task: "SYNC_VOLUMES",
    deploymentId: "dep-1",
    job: "job-1",
    inflight_retries: 0,
    jobs: [{ job: "job-1", state: JobState.RUNNING, node: "node-1", revision: 2 }],
    deployment: { id: "dep-1", status: "RUNNING", active_revision: 2, vault: { vault_key: "k" } },
    ...over,
  } as unknown as OutstandingTasksDocument;
}

const pushed = (...results: JobVolumeResult[]): VolumesWorkerMessage => ({ event: "PUSHED", results });

beforeEach(() => {
  spawned.length = 0;
  reply = pushed({
    job: "job-1",
    node: "node-1",
    status: "mounted",
    volumes: [{ name: "datasets", status: "mounted" }],
  });
  revisionsFindOne.mockReset().mockResolvedValue({ job_definition: definition });
  eventsInsertOne.mockReset().mockResolvedValue({});
  deploymentsUpdateOne.mockReset().mockReturnValue({ catch: () => undefined });
  deploymentVolumesFind.mockReset().mockReturnValue({
    sort: () => ({
      toArray: async () => [
        { deployment: "dep-1", name: "datasets", volume_id: "v1" },
        { deployment: "dep-1", name: "static-mounted", volume_id: "v2" },
      ],
    }),
  });
  volumesFind.mockReset().mockReturnValue({
    toArray: async () => [
      {
        id: "v1",
        provider: VolumeProvider.BYO,
        type: VolumeType.S3,
        config: { bucket: "bkt/datasets", iam: { region: "us-east-1", access_key_id: "ak", secret_access_key: "sk" } },
      },
      {
        id: "v2",
        provider: VolumeProvider.BYO,
        type: VolumeType.S3,
        config: { bucket: "bkt/static", iam: { region: "us-east-1", access_key_id: "ak2", secret_access_key: "sk2" } },
      },
    ],
  });
});

describe("runSyncVolumesTask", () => {
  it("mounts volumes not already mounted via op.args.volumes and never touches deployment retry state", async () => {
    const result = await runSyncVolumesTask(db, makeTask(), signal());

    expect(result).toEqual({ outcome: "COMPLETED", successCount: 1 });
    expect(deploymentsUpdateOne).not.toHaveBeenCalled();
    expect(spawned.map(({ data }) => data)).toEqual([
      {
        vault: "k",
        operation: "sync",
        payloads: [
          {
            name: "datasets",
            volume: {
              type: "s3",
              bucket: "bkt/datasets",
              IAM: { REGION: "us-east-1", ACCESS_KEY_ID: "ak", SECRET_ACCESS_KEY: "sk" },
            },
            ops: [{ id: "trainer", target: "datasets", readonly: false }],
          },
        ],
        jobs: [{ job: "job-1", node: "node-1" }],
      },
    ]);
    expect(eventsInsertOne).toHaveBeenCalledWith(expect.objectContaining({ type: "JOB_VOLUMES_SYNCED" }));
  });

  it("retries with bounded backoff on retryable error without mutating deployment state", async () => {
    reply = pushed({
      job: "job-1",
      node: "node-1",
      status: "failed",
      retryable: true,
      error: "datasets: Job definition has not been set yet",
      volumes: [{ name: "datasets", status: "failed", retryable: true, error: "Job definition has not been set yet" }],
    });

    const result = await runSyncVolumesTask(db, makeTask({ inflight_retries: 0 }), signal());

    expect(result).toEqual({ outcome: "RETRY", successCount: 0, retryAfterMs: 5_000 });
    expect(deploymentsUpdateOne).not.toHaveBeenCalled();
  });

  it("gives up and completes cleanly at MAX_SYNC_VOLUMES_RETRIES so the deployment never enters ERROR", async () => {
    reply = pushed({
      job: "job-1",
      node: "node-1",
      status: "failed",
      retryable: true,
      error: "datasets: network timeout",
      volumes: [{ name: "datasets", status: "failed", retryable: true, error: "network timeout" }],
    });

    const result = await runSyncVolumesTask(
      db,
      makeTask({ inflight_retries: MAX_SYNC_VOLUMES_RETRIES }),
      signal()
    );

    expect(result).toEqual({ outcome: "COMPLETED", successCount: 0 });
    expect(deploymentsUpdateOne).not.toHaveBeenCalled();
    expect(eventsInsertOne).toHaveBeenCalledWith(
      expect.objectContaining({ type: "JOB_VOLUMES_SYNC_FAILED", message: expect.stringContaining("giving up") })
    );
  });

  it("reports accurate partial success counts when one volume mounts and another fails permanently", async () => {
    deploymentVolumesFind.mockReturnValue({
      sort: () => ({
        toArray: async () => [
          { deployment: "dep-1", name: "a-bad", volume_id: "v1" },
          { deployment: "dep-1", name: "b-good", volume_id: "v2" },
        ],
      }),
    });
    reply = pushed({
      job: "job-1",
      node: "node-1",
      status: "failed",
      retryable: false,
      error: "a-bad: invalid credentials",
      volumes: [
        { name: "a-bad", status: "failed", retryable: false, error: "invalid credentials" },
        { name: "b-good", status: "mounted" },
      ],
    });

    const result = await runSyncVolumesTask(db, makeTask(), signal());

    expect(result).toEqual({ outcome: "COMPLETED", successCount: 1 });
    expect(eventsInsertOne).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "JOB_VOLUMES_SYNC_FAILED",
        message: expect.stringContaining("mounted 1/2 volume(s)"),
      })
    );
  });

  it("unmounts any volume that was detached mid-sync to prevent ghost mounts", async () => {
    // First load sees `datasets`; second load (post-sync) sees it was detached.
    deploymentVolumesFind
      .mockReturnValueOnce({
        sort: () => ({ toArray: async () => [{ deployment: "dep-1", name: "datasets", volume_id: "v1" }] }),
      })
      .mockReturnValueOnce({
        sort: () => ({ toArray: async () => [] }),
      });

    await runSyncVolumesTask(db, makeTask(), signal());

    expect(spawned).toHaveLength(2);
    expect(spawned[1].data).toEqual({
      vault: "k",
      operation: "unmount",
      name: "datasets",
      jobs: [{ job: "job-1", node: "node-1" }],
    });
  });

  it("reconciles 409 config conflicts by reloading fresh credentials from MongoDB before swapping", async () => {
    let call = 0;
    volumesFind.mockImplementation(() => {
      call += 1;
      const key = call === 1 ? "stale-sk" : "rotated-sk";
      return {
        toArray: async () => [
          {
            id: "v1",
            provider: VolumeProvider.BYO,
            type: VolumeType.S3,
            config: { bucket: "bkt/datasets", iam: { region: "us-east-1", access_key_id: "ak", secret_access_key: key } },
          },
        ],
      };
    });
    deploymentVolumesFind.mockReturnValue({
      sort: () => ({ toArray: async () => [{ deployment: "dep-1", name: "datasets", volume_id: "v1" }] }),
    });

    const replies: VolumesWorkerMessage[] = [
      pushed({
        job: "job-1",
        node: "node-1",
        status: "failed",
        retryable: false,
        error: "datasets: already mounted with a different configuration",
        volumes: [{ name: "datasets", status: "failed", retryable: false, conflict: true, error: "conflict" }],
      }),
      pushed({ job: "job-1", node: "node-1", status: "mounted" }),
    ];
    const { VaultWorker } = await import("../../../worker/Worker.js");
    for (const msg of replies) {
      vi.mocked(VaultWorker).mockImplementationOnce(function (
        _file: string | URL,
        { workerData }: { workerData: unknown }
      ) {
        const worker = Object.assign(new EventEmitter(), { terminate: vi.fn(async () => 0) });
        spawned.push({ data: workerData, worker });
        setImmediate(() => worker.emit("message", msg));
        return worker as never;
      });
    }

    const result = await runSyncVolumesTask(db, makeTask(), signal());

    expect(result).toEqual({ outcome: "COMPLETED", successCount: 1 });
    expect(spawned).toHaveLength(2);
    expect(spawned[1].data).toMatchObject({
      operation: "swap",
      jobs: [
        {
          job: "job-1",
          node: "node-1",
          payload: {
            name: "datasets",
            volume: { IAM: { SECRET_ACCESS_KEY: "rotated-sk" } },
          },
        },
      ],
    });
  });

  it("catches worker ERROR throws and retries within MAX_SYNC_VOLUMES_RETRIES without throwing to consumer", async () => {
    reply = { event: "ERROR", error: "vault signing unavailable" };

    const retrying = await runSyncVolumesTask(db, makeTask({ inflight_retries: 0 }), signal());
    expect(retrying).toEqual({ outcome: "RETRY", successCount: 0, retryAfterMs: 5_000 });

    const gaveUp = await runSyncVolumesTask(
      db,
      makeTask({ inflight_retries: MAX_SYNC_VOLUMES_RETRIES }),
      signal()
    );
    expect(gaveUp).toEqual({ outcome: "COMPLETED", successCount: 0 });
    expect(deploymentsUpdateOne).not.toHaveBeenCalled();
  });

  it("completes without spawning a worker when the job is no longer running", async () => {
    const result = await runSyncVolumesTask(
      db,
      makeTask({ jobs: [{ job: "job-1", state: JobState.STOPPED, node: "node-1" }] as OutstandingTasksDocument["jobs"] }),
      signal()
    );

    expect(result).toEqual({ outcome: "COMPLETED", successCount: 0 });
    expect(spawned).toHaveLength(0);
  });
});
