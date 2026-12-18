import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fastify, { type FastifyInstance, type InjectOptions, type RouteHandler } from "fastify";
import type { WithId } from "mongodb";

import { addSchemas } from "../../../../../schema/index.schema.js";
import { DeploymentUpdateVolumeSchema } from "../../../../../schema/patch/deployments/[id]/deploymentUpdateVolume.schema.js";
import { decorateReplyLocals } from "../../../../../testing/decorateReplyLocals.js";
import { deploymentUpdateVolumeHandler } from "./index.js";
import { VolumeProvider, VolumeType, type DeploymentDocument } from "../../../../../../types/index.js";
import type { VolumesWorkerData } from "../../../../../../volumes/index.js";

const { spawned } = vi.hoisted(() => ({ spawned: [] as VolumesWorkerData[] }));

vi.mock("../../../../../../repositories/index.js", () => ({
  withTransaction: async <T>(fn: (session: unknown) => Promise<T>) => fn({}),
}));

vi.mock("../../../../../../worker/Worker.js", async () => {
  const { EventEmitter } = await import("node:events");
  class FakeVaultWorker extends EventEmitter {
    constructor(_file: string, options: { workerData: VolumesWorkerData }) {
      super();
      spawned.push(options.workerData);
      setImmediate(() =>
        this.emit("message", {
          event: "PUSHED",
          results: options.workerData.jobs.map(({ job, node }) => ({
            job,
            node,
            status: "mounted",
            flushed: true,
          })),
        })
      );
    }
  }
  return {
    VaultWorker: FakeVaultWorker,
    workerErrorFormatter: (error: unknown) => (error instanceof Error ? error.message : String(error)),
  };
});

const OWNER = "1".repeat(44);
const DEPLOYMENT = "2".repeat(44);
const VAULT = "3".repeat(44);
const NODE = "4".repeat(44);
const VAULT_KEY = "encrypted-vault-key";
const AUTH_HEADERS = { "x-user-id": OWNER, authorization: "sig" };
const NOW = new Date("2026-12-17T00:00:00.000Z");

const DEFINITION = {
  version: "0.1",
  ops: [{ type: "container/run", id: "trainer", args: { image: "img" } }],
};

const deploymentDoc: Record<string, unknown> = {
  id: DEPLOYMENT,
  vault: VAULT,
  active_revision: 1,
  confidential: true,
};

const setDeployment: RouteHandler<{ Params: { deployment: string } }> = async (_req, res) => {
  res.locals.deployment = deploymentDoc as unknown as WithId<DeploymentDocument>;
};

const db = {
  vaults: { findOne: vi.fn() },
  revisions: { findOne: vi.fn(), find: vi.fn() },
  jobs: { find: vi.fn() },
  events: { insertOne: vi.fn() },
  volumes: { findOne: vi.fn(), updateOne: vi.fn() },
  deployment_volumes: { findOne: vi.fn(), updateOne: vi.fn() },
};

async function buildServer(): Promise<FastifyInstance> {
  const server = fastify({ logger: false, ajv: { customOptions: { coerceTypes: false } } });
  addSchemas(server);
  decorateReplyLocals(server, db);
  server.patch(
    "/deployments/:deployment/volumes/:name",
    { schema: DeploymentUpdateVolumeSchema, preHandler: [setDeployment] },
    deploymentUpdateVolumeHandler
  );
  await server.ready();
  return server;
}

describe("PATCH /deployments/:deployment/volumes/:name", () => {
  let server: FastifyInstance;

  beforeEach(async () => {
    spawned.length = 0;
    deploymentDoc.confidential = true;
    db.vaults.findOne.mockReset().mockResolvedValue({ vault: VAULT, owner: OWNER, vault_key: VAULT_KEY });
    db.revisions.findOne.mockReset().mockResolvedValue({ job_definition: DEFINITION });
    db.revisions.find.mockReset().mockReturnValue({ toArray: async () => [] });
    db.jobs.find.mockReset().mockReturnValue({ toArray: async () => [] });
    db.events.insertOne.mockReset().mockResolvedValue({ acknowledged: true });
    db.deployment_volumes.findOne.mockReset().mockResolvedValue({
      deployment: DEPLOYMENT,
      owner: OWNER,
      name: "datasets",
      volume_id: "vol-1",
      ops: [{ id: "trainer", target: "/home/datasets" }],
      created_at: NOW,
      updated_at: NOW,
    });
    db.deployment_volumes.updateOne.mockReset().mockResolvedValue({ acknowledged: true });
    db.volumes.findOne.mockReset().mockResolvedValue({
      id: "vol-1",
      owner: OWNER,
      provider: VolumeProvider.BYO,
      type: VolumeType.S3,
      config: {
        bucket: "old-bucket",
        iam: { region: "us-east-1", access_key_id: "old-ak", secret_access_key: "old-sk" },
      },
      created_at: NOW,
      updated_at: NOW,
    });
    db.volumes.updateOne.mockReset().mockResolvedValue({ acknowledged: true });
    server = await buildServer();
  });

  afterEach(async () => await server.close());

  const patch = (payload: InjectOptions["payload"], name = "datasets") =>
    server.inject({
      method: "PATCH",
      url: `/deployments/${DEPLOYMENT}/volumes/${name}`,
      headers: AUTH_HEADERS,
      payload,
    });

  it("updates credentials/bucket and remounts it in running jobs", async () => {
    const jobA = "A".repeat(44);
    db.jobs.find.mockReturnValue({ toArray: async () => [{ job: jobA, node: NODE, revision: 1 }] });

    const newVolume = {
      type: "s3",
      bucket: "new-bucket/v2",
      IAM: { REGION: "eu-west-1", ACCESS_KEY_ID: "new-ak", SECRET_ACCESS_KEY: "new-sk" },
    };
    const res = await patch({ volume: newVolume });

    expect(res.statusCode).toBe(200);
    expect(res.json().volume).toMatchObject({ name: "datasets", bucket: "new-bucket/v2", region: "eu-west-1" });
    expect(res.body).not.toContain("new-sk");
    expect(spawned).toEqual([
      {
        vault: VAULT_KEY,
        operation: "swap",
        jobs: [
          {
            job: jobA,
            node: NODE,
            payload: {
              name: "datasets",
              volume: newVolume,
              ops: [{ id: "trainer", target: "/home/datasets", readonly: false }],
            },
          },
        ],
      },
    ]);
    expect(db.events.insertOne).toHaveBeenCalledWith(expect.objectContaining({ type: "VOLUME_UPDATED" }));
  });

  it("remounts a volume without ops where the running job's definition mounts it", async () => {
    const jobA = "A".repeat(44);
    db.jobs.find.mockReturnValue({ toArray: async () => [{ job: jobA, node: NODE, revision: 1 }] });
    db.revisions.findOne.mockResolvedValue({
      job_definition: {
        version: "0.1",
        ops: [
          {
            type: "container/run",
            id: "trainer",
            args: { image: "img", volumes: [{ name: "datasets", dest: "/data", readonly: true }] },
          },
        ],
      },
    });
    db.deployment_volumes.findOne.mockResolvedValue({
      deployment: DEPLOYMENT,
      owner: OWNER,
      name: "datasets",
      volume_id: "vol-1",
      created_at: NOW,
      updated_at: NOW,
    });

    const res = await patch({
      volume: { type: "s3", bucket: "new-bucket", IAM: { REGION: "eu-west-1", ACCESS_KEY_ID: "ak", SECRET_ACCESS_KEY: "sk" } },
    });

    expect(res.statusCode).toBe(200);
    expect(spawned[0]?.jobs).toEqual([
      expect.objectContaining({
        job: jobA,
        payload: expect.objectContaining({ ops: [{ id: "trainer", target: "/data", readonly: true }] }),
      }),
    ]);
  });

  it("rejects an empty update body with 400", async () => {
    const res = await patch({});
    expect(res.statusCode).toBe(400);
  });

  it("returns 404 when the volume is not attached to the deployment", async () => {
    db.deployment_volumes.findOne.mockResolvedValue(null);

    const res = await patch({ ops: [{ id: "trainer", target: "/data", readonly: true }] });
    expect(res.statusCode).toBe(404);
    expect(spawned).toHaveLength(0);
  });
});
