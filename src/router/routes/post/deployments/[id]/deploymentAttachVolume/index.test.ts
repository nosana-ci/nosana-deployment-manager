import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fastify, { type FastifyInstance, type InjectOptions, type RouteHandler } from "fastify";
import type { WithId } from "mongodb";

import { addSchemas } from "../../../../../schema/index.schema.js";
import { DeploymentAttachVolumeSchema } from "../../../../../schema/post/deployments/[id]/deploymentAttachVolume.schema.js";
import { decorateReplyLocals } from "../../../../../testing/decorateReplyLocals.js";
import { deploymentAttachVolumeHandler } from "./index.js";
import type { DeploymentDocument } from "../../../../../../types/index.js";
import type { VolumesWorkerData } from "../../../../../../volumes/index.js";

const { spawned, workerFailure } = vi.hoisted(() => ({
  spawned: [] as VolumesWorkerData[],
  workerFailure: { message: null as string | null },
}));

vi.mock("../../../../../../repositories/index.js", () => ({
  withTransaction: async <T>(fn: (session: unknown) => Promise<T>) => fn({}),
}));

vi.mock("../../../../../../worker/Worker.js", async () => {
  const { EventEmitter } = await import("node:events");
  class FakeVaultWorker extends EventEmitter {
    constructor(_file: string, options: { workerData: VolumesWorkerData }) {
      super();
      spawned.push(options.workerData);
      setImmediate(() => {
        if (workerFailure.message) {
          this.emit("message", { event: "ERROR", error: workerFailure.message });
          return;
        }
        this.emit("message", {
          event: "PUSHED",
          results: options.workerData.jobs.map(({ job, node }) => ({
            job,
            node,
            status: "mounted",
            mounted: {
              name: "datasets",
              type: "s3",
              ops: [{ id: "trainer", target: "/home/datasets", readonly: false }],
            },
          })),
        });
      });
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

const DEFINITION = {
  version: "0.1",
  ops: [
    { type: "container/run", id: "trainer", args: { image: "img" } },
    { type: "container/run", id: "evaluator", args: { image: "img" } },
  ],
};

const VALID_BODY = {
  ops: [{ id: "trainer", target: "/home/datasets" }, { id: "evaluator", target: "/home/datasets" }],
  name: "datasets",
  volume: {
    type: "s3",
    bucket: "my-bucket/datasets",
    url: "https://r2.example.com",
    IAM: { REGION: "auto", ACCESS_KEY_ID: "ak-secret", SECRET_ACCESS_KEY: "sk-secret" },
  },
};

const deploymentDoc: Record<string, unknown> = {
  id: DEPLOYMENT,
  vault: VAULT,
  active_revision: 2,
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
  volumes: { find: vi.fn(), insertOne: vi.fn() },
  deployment_volumes: { find: vi.fn(), findOne: vi.fn(), insertOne: vi.fn() },
};

function runningJobs(jobs: Array<{ job: string; node: string | null; revision?: number }>) {
  db.jobs.find.mockReturnValue({ toArray: async () => jobs });
}

async function buildServer(): Promise<FastifyInstance> {
  const server = fastify({ logger: false, ajv: { customOptions: { coerceTypes: false } } });
  addSchemas(server);
  decorateReplyLocals(server, db);
  server.post(
    "/deployments/:deployment/volumes",
    { schema: DeploymentAttachVolumeSchema, preHandler: [setDeployment] },
    deploymentAttachVolumeHandler
  );
  await server.ready();
  return server;
}

describe("POST /deployments/:deployment/volumes", () => {
  let server: FastifyInstance;

  beforeEach(async () => {
    spawned.length = 0;
    workerFailure.message = null;
    deploymentDoc.confidential = true;
    db.vaults.findOne.mockReset().mockResolvedValue({ vault: VAULT, owner: OWNER, vault_key: VAULT_KEY });
    db.revisions.findOne.mockReset().mockResolvedValue({ job_definition: DEFINITION });
    db.revisions.find.mockReset().mockReturnValue({ toArray: async () => [] });
    db.jobs.find.mockReset();
    db.events.insertOne.mockReset().mockResolvedValue({ acknowledged: true });
    db.volumes.find.mockReset().mockReturnValue({ toArray: async () => [] });
    db.volumes.insertOne.mockReset().mockResolvedValue({ acknowledged: true });
    db.deployment_volumes.find.mockReset().mockReturnValue({ sort: () => ({ toArray: async () => [] }) });
    db.deployment_volumes.findOne.mockReset().mockResolvedValue(null);
    db.deployment_volumes.insertOne.mockReset().mockResolvedValue({ acknowledged: true });
    runningJobs([]);
    server = await buildServer();
  });

  afterEach(async () => await server.close());

  const attach = (payload: InjectOptions["payload"]) =>
    server.inject({
      method: "POST",
      url: `/deployments/${DEPLOYMENT}/volumes`,
      headers: AUTH_HEADERS,
      payload,
    });

  it.each([undefined, [], [{ id: "trainer" }], [{ id: "trainer", target: "" }]])(
    "rejects missing operations or mount paths before persisting: %j",
    async (ops) => {
      const res = await attach({ ...VALID_BODY, ops });
      expect(res.statusCode).toBe(400);
      expect(db.volumes.insertOne).not.toHaveBeenCalled();
      expect(spawned).toHaveLength(0);
    }
  );

  it("persists the encrypted volume and mounts it per job using each job's own revision", async () => {
    const jobA = "A".repeat(44);
    const jobB = "B".repeat(44);
    runningJobs([
      { job: jobA, node: NODE, revision: 2 },
      { job: jobB, node: NODE, revision: 1 },
    ]);
    db.revisions.find.mockReturnValue({
      toArray: async () => [
        {
          revision: 1,
          job_definition: { version: "0.1", ops: [{ type: "container/run", id: "trainer", args: { image: "img" } }] },
        },
      ],
    });

    const res = await attach(VALID_BODY);

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.volume).toMatchObject({
      name: "datasets",
      provider: "byo",
      type: "s3",
      bucket: "my-bucket/datasets",
      url: "https://r2.example.com",
      region: "auto",
    });
    expect(res.body).not.toContain("ak-secret");
    expect(res.body).not.toContain("sk-secret");
    expect(body.jobs).toHaveLength(2);
    expect(spawned).toEqual([
      {
        vault: VAULT_KEY,
        operation: "mount",
        jobs: [
          {
            job: jobA,
            node: NODE,
            payload: {
              name: "datasets",
              volume: VALID_BODY.volume,
              ops: [
                { id: "trainer", target: "/home/datasets", readonly: false },
                { id: "evaluator", target: "/home/datasets", readonly: false },
              ],
            },
          },
          {
            job: jobB,
            node: NODE,
            payload: {
              name: "datasets",
              volume: VALID_BODY.volume,
              ops: [{ id: "trainer", target: "/home/datasets", readonly: false }],
            },
          },
        ],
      },
    ]);
    expect(db.events.insertOne).toHaveBeenCalledWith(expect.objectContaining({ type: "VOLUME_ATTACHED" }));
  });

  it("still returns 200 with per-job failures if the worker fails after DB commit", async () => {
    const jobA = "A".repeat(44);
    runningJobs([{ job: jobA, node: NODE, revision: 2 }]);
    workerFailure.message = "signing service unreachable";

    const res = await attach(VALID_BODY);

    expect(res.statusCode).toBe(200);
    expect(res.json().jobs).toEqual([
      { job: jobA, node: NODE, status: "failed", error: "signing service unreachable" },
    ]);
  });

  it("rejects attaching an 11th volume with 400", async () => {
    const bindings = Array.from({ length: 10 }, (_, i) => ({
      deployment: DEPLOYMENT,
      name: `vol-${i}`,
      volume_id: `id-${i}`,
      ops: [{ id: "trainer", target: `/vol-${i}` }],
    }));
    const volumes = bindings.map((b) => ({ id: b.volume_id }));
    db.deployment_volumes.find.mockReturnValue({ sort: () => ({ toArray: async () => bindings }) });
    db.volumes.find.mockReturnValue({ toArray: async () => volumes });

    const res = await attach(VALID_BODY);

    expect(res.statusCode).toBe(400);
    expect(res.json().error).toContain("10");
    expect(db.volumes.insertOne).not.toHaveBeenCalled();
  });

  it("rejects a target on, over or under another volume of the operation with 400", async () => {
    const bindings = [
      { deployment: DEPLOYMENT, name: "cache", volume_id: "id-cache", ops: [{ id: "trainer", target: "/home/cache" }] },
    ];
    db.deployment_volumes.find.mockReturnValue({ sort: () => ({ toArray: async () => bindings }) });
    db.volumes.find.mockReturnValue({ toArray: async () => [{ id: "id-cache" }] });

    const res = await attach({ ...VALID_BODY, ops: [{ id: "trainer", target: "/home" }] });

    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe(
      'Volume "datasets" at "/home" overlaps volume "cache" at "/home/cache" in operation "trainer".'
    );
    expect(db.volumes.insertOne).not.toHaveBeenCalled();
  });

  it("rejects non-confidential deployments with 400", async () => {
    deploymentDoc.confidential = false;

    const res = await attach(VALID_BODY);

    expect(res.statusCode).toBe(400);
    expect(res.json().error).toContain("confidential");
    expect(db.volumes.insertOne).not.toHaveBeenCalled();
  });

  it("rejects private/SSRF endpoint URLs with 400", async () => {
    const res = await attach({
      ...VALID_BODY,
      volume: { ...VALID_BODY.volume, url: "http://169.254.169.254" },
    });

    expect(res.statusCode).toBe(400);
    expect(db.volumes.insertOne).not.toHaveBeenCalled();
  });

  it("rejects unknown ops in explicit ops list with 400", async () => {
    const res = await attach({ ...VALID_BODY, ops: [{ id: "nonexistent", target: "/data" }] });

    expect(res.statusCode).toBe(400);
    expect(res.json().error).toContain("Unknown");
    expect(db.volumes.insertOne).not.toHaveBeenCalled();
  });

  it("returns 409 when a volume with the same name is already attached", async () => {
    const existing = { deployment: DEPLOYMENT, name: "datasets", volume_id: "v1", ops: VALID_BODY.ops };
    db.deployment_volumes.find.mockReturnValue({ sort: () => ({ toArray: async () => [existing] }) });
    db.deployment_volumes.findOne.mockResolvedValue(existing);

    const res = await attach(VALID_BODY);

    expect(res.statusCode).toBe(409);
    expect(spawned).toHaveLength(0);
  });
});
