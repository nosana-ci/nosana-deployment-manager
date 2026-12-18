import { EventEmitter } from "node:events";

import { describe, it, expect, vi, beforeEach } from "vitest";
import { ObjectId, type Db } from "mongodb";

import { JobState, type OutstandingTasksDocument } from "../../../types/index.js";
import type { JobDefinitionPush, UpdateWorkerMessage } from "./worker.js";

const revisionsFindOne = vi.fn();
const jobsUpdateOne = vi.fn();
const eventsInsertOne = vi.fn();
const deploymentsUpdateOne = vi.fn();
const deploymentVolumesFind = vi.fn();
const volumesFind = vi.fn();
const scheduleTask = vi.fn();
const spawned: { data: unknown; worker: EventEmitter & { terminate: () => Promise<number> } }[] = [];
let reply: UpdateWorkerMessage | null = null;

vi.mock("../../scheduleTask.js", () => ({
  scheduleTask: (...a: unknown[]) => scheduleTask(...a),
}));

vi.mock("../../../worker/Worker.js", () => ({
  VaultWorker: vi.fn(function (_file: string, { workerData }: { workerData: unknown }) {
    const worker = Object.assign(new EventEmitter(), { terminate: vi.fn(async () => 0) });
    spawned.push({ data: workerData, worker });
    if (reply) {
      const message = reply;
      setImmediate(() => worker.emit("message", message));
    }
    return worker;
  }),
}));
vi.mock("../../../repositories/index.js", () => ({
  getRepository: (name: string) => ({
    collection: {
      revisions: { findOne: (...a: unknown[]) => revisionsFindOne(...a) },
      jobs: { updateOne: (...a: unknown[]) => jobsUpdateOne(...a) },
      events: { insertOne: (...a: unknown[]) => eventsInsertOne(...a) },
      deployments: { updateOne: (...a: unknown[]) => deploymentsUpdateOne(...a) },
      deployment_volumes: { find: (...a: unknown[]) => deploymentVolumesFind(...a) },
      volumes: { find: (...a: unknown[]) => volumesFind(...a) },
    }[name],
  }),
}));

import { runUpdateTask } from "./run.js";

const db = {} as Db;
const signal = () => new AbortController().signal;

const definition = { version: "0.1", type: "container", ops: [] };

function makeTask(over: Partial<OutstandingTasksDocument> = {}): OutstandingTasksDocument {
  return {
    _id: new ObjectId(),
    task: "UPDATE",
    deploymentId: "dep-1",
    inflight_retries: 0,
    jobs: [
      { job: "old-1", state: JobState.RUNNING, revision: 1 },
      { job: "old-2", state: JobState.RUNNING, revision: 1 },
      { job: "current", state: JobState.RUNNING, revision: 2 },
      { job: "queued", state: JobState.QUEUED, revision: 1 },
    ],
    deployment: { id: "dep-1", status: "RUNNING", active_revision: 2, ssh_public_keys: [], vault: { vault_key: "k" } },
    ...over,
  } as unknown as OutstandingTasksDocument;
}

const pushed = (...pushes: JobDefinitionPush[]): UpdateWorkerMessage => ({ event: "PUSHED", pushes });

beforeEach(() => {
  spawned.length = 0;
  reply = pushed({ job: "old-1", outcome: "UPDATED" }, { job: "old-2", outcome: "UPDATED" });
  revisionsFindOne.mockReset().mockResolvedValue({ job_definition: definition });
  jobsUpdateOne.mockReset().mockResolvedValue({});
  eventsInsertOne.mockReset().mockResolvedValue({});
  deploymentsUpdateOne.mockReset().mockReturnValue({ catch: () => undefined });
  deploymentVolumesFind.mockReset().mockReturnValue({ sort: () => ({ toArray: async () => [] }) });
  volumesFind.mockReset().mockReturnValue({ toArray: async () => [] });
  scheduleTask.mockReset().mockResolvedValue(true);
});

describe("runUpdateTask", () => {
  it("sends the active revision's definition to the nodes of the running jobs on another revision", async () => {
    await runUpdateTask(db, makeTask(), signal());

    expect(revisionsFindOne).toHaveBeenCalledWith({ deployment: "dep-1", revision: 2 }, { projection: { job_definition: 1 } });
    expect(spawned.map(({ data }) => data)).toEqual([{ vault: "k", definition, jobs: ["old-1", "old-2"] }]);
  });

  it("moves each job its node accepted to the active revision, fenced on the one it was on", async () => {
    const result = await runUpdateTask(db, makeTask(), signal());

    expect(result).toEqual({ outcome: "COMPLETED", successCount: 2 });
    expect(jobsUpdateOne).toHaveBeenCalledWith({ job: "old-1", revision: 1 }, { $set: { revision: 2, updated_at: expect.any(Date) } });
    expect(jobsUpdateOne).toHaveBeenCalledWith({ job: "old-2", revision: 1 }, { $set: { revision: 2, updated_at: expect.any(Date) } });
    expect(eventsInsertOne).toHaveBeenCalledWith(expect.objectContaining({ type: "JOB_DEFINITION_UPDATED" }));
  });

  it("retries on the backoff while a node has not taken it, keeping the jobs that were updated", async () => {
    reply = pushed({ job: "old-1", outcome: "UPDATED" }, { job: "old-2", outcome: "FAILED", error: "409 busy" });

    const result = await runUpdateTask(db, makeTask(), signal());

    expect(result).toMatchObject({ outcome: "RETRY", successCount: 1, retryAfterMs: expect.any(Number) });
    expect(jobsUpdateOne).toHaveBeenCalledOnce();
    expect(eventsInsertOne).toHaveBeenCalledWith(
      expect.objectContaining({ type: "JOB_DEFINITION_UPDATE_FAILED", message: expect.stringContaining("409 busy") })
    );
  });

  it("needs nothing for a job its node no longer runs: it completes without retrying or moving it", async () => {
    reply = pushed({ job: "old-1", outcome: "UPDATED" }, { job: "old-2", outcome: "GONE" });

    const result = await runUpdateTask(db, makeTask(), signal());

    expect(result).toEqual({ outcome: "COMPLETED", successCount: 1 });
    expect(jobsUpdateOne).toHaveBeenCalledOnce();
    expect(jobsUpdateOne).toHaveBeenCalledWith({ job: "old-1", revision: 1 }, expect.anything());
  });

  it("completes without a worker when every running job already runs the active revision", async () => {
    const task = makeTask({ jobs: [{ job: "current", state: JobState.RUNNING, revision: 2 }] as OutstandingTasksDocument["jobs"] });

    const result = await runUpdateTask(db, task, signal());

    expect(result).toEqual({ outcome: "COMPLETED", successCount: 0 });
    expect(spawned).toHaveLength(0);
  });

  it("fails loudly when the active revision is missing", async () => {
    revisionsFindOne.mockResolvedValue(null);

    await expect(runUpdateTask(db, makeTask(), signal())).rejects.toThrow("Revision 2 of dep-1 not found");
  });

  it("surfaces a worker that could not start (no vault key, no kit)", async () => {
    reply = { event: "ERROR", error: "vault locked" };

    await expect(runUpdateTask(db, makeTask(), signal())).rejects.toThrow("vault locked");
  });

  it("stops the worker and records nothing when the lease ends first", async () => {
    reply = null;
    const controller = new AbortController();

    const running = runUpdateTask(db, makeTask(), controller.signal);
    await vi.waitFor(() => expect(spawned).toHaveLength(1));
    controller.abort();

    await expect(running).resolves.toEqual({ outcome: "ABORTED", successCount: 0 });
    expect(spawned[0].worker.terminate).toHaveBeenCalled();
    expect(jobsUpdateOne).not.toHaveBeenCalled();
  });

  it("merges decrypted deployment S3 volumes into the pushed definition and schedules SYNC_VOLUMES when needed", async () => {
    const defWithOp = {
      version: "0.1",
      type: "container",
      ops: [{ type: "container/run", id: "trainer", args: { image: "img" } }],
    };
    revisionsFindOne.mockResolvedValue({ job_definition: defWithOp });
    deploymentVolumesFind.mockReturnValue({
      sort: () => ({ toArray: async () => [{ deployment: "dep-1", name: "models", volume_id: "v1" }] }),
    });
    volumesFind.mockReturnValue({
      toArray: async () => [
        {
          id: "v1",
          provider: "byo",
          type: "s3",
          config: { bucket: "bkt/models", iam: { region: "us-east-1", access_key_id: "ak", secret_access_key: "sk" } },
        },
      ],
    });

    await runUpdateTask(db, makeTask(), signal());

    expect(spawned[0].data).toMatchObject({
      definition: {
        ...defWithOp,
        volumes: {
          models: {
            type: "s3",
            bucket: "bkt/models",
            IAM: { REGION: "us-east-1", ACCESS_KEY_ID: "ak", SECRET_ACCESS_KEY: "sk" },
          },
        },
      },
    });
    expect(scheduleTask).toHaveBeenCalledWith(
      db,
      "SYNC_VOLUMES",
      "dep-1",
      "RUNNING",
      expect.any(Date),
      { job: "old-1", idempotent: true }
    );
    expect(scheduleTask).toHaveBeenCalledWith(
      db,
      "SYNC_VOLUMES",
      "dep-1",
      "RUNNING",
      expect.any(Date),
      { job: "old-2", idempotent: true }
    );
  });
});
