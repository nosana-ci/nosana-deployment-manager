import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fastify, { type FastifyInstance, type RouteHandler } from "fastify";
import type { WithId } from "mongodb";

import { addSchemas } from "../../../../../schema/index.schema.js";
import { DeploymentDetachVolumeSchema } from "../../../../../schema/delete/deployments/[id]/deploymentDetachVolume.schema.js";
import { decorateReplyLocals } from "../../../../../testing/decorateReplyLocals.js";
import { deploymentDetachVolumeHandler } from "./index.js";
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
          results: options.workerData.jobs.map(({ job, node }, idx) =>
            idx === 0
              ? { job, node, status: "unmounted", flushed: true }
              : { job, node, status: "not_mounted" }
          ),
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

const setDeployment: RouteHandler<{ Params: { deployment: string } }> = async (_req, res) => {
  res.locals.deployment = {
    id: DEPLOYMENT,
    vault: VAULT,
    active_revision: 1,
    confidential: true,
  } as unknown as WithId<DeploymentDocument>;
};

const db = {
  vaults: { findOne: vi.fn() },
  revisions: { findOne: vi.fn() },
  jobs: { find: vi.fn() },
  events: { insertOne: vi.fn() },
  volumes: { deleteMany: vi.fn() },
  deployment_volumes: { findOne: vi.fn(), deleteOne: vi.fn(), distinct: vi.fn() },
};

async function buildServer(): Promise<FastifyInstance> {
  const server = fastify({ logger: false });
  addSchemas(server);
  decorateReplyLocals(server, db);
  server.delete(
    "/deployments/:deployment/volumes/:name",
    { schema: DeploymentDetachVolumeSchema, preHandler: [setDeployment] },
    deploymentDetachVolumeHandler
  );
  await server.ready();
  return server;
}

describe("DELETE /deployments/:deployment/volumes/:name", () => {
  let server: FastifyInstance;

  beforeEach(async () => {
    spawned.length = 0;
    workerFailure.message = null;
    db.vaults.findOne.mockReset().mockResolvedValue({ vault: VAULT, owner: OWNER, vault_key: VAULT_KEY });
    db.revisions.findOne.mockReset().mockResolvedValue({
      job_definition: { version: "0.1", ops: [{ type: "container/run", id: "trainer", args: { image: "img" } }] },
    });
    db.jobs.find.mockReset().mockReturnValue({ toArray: async () => [] });
    db.events.insertOne.mockReset().mockResolvedValue({ acknowledged: true });
    db.deployment_volumes.findOne.mockReset().mockResolvedValue({
      deployment: DEPLOYMENT,
      name: "datasets",
      volume_id: "vol-1",
    });
    db.deployment_volumes.deleteOne.mockReset().mockResolvedValue({ deletedCount: 1 });
    db.deployment_volumes.distinct.mockReset().mockResolvedValue([]);
    db.volumes.deleteMany.mockReset().mockResolvedValue({ deletedCount: 1 });
    server = await buildServer();
  });

  afterEach(async () => await server.close());

  const detach = (name = "datasets") =>
    server.inject({
      method: "DELETE",
      url: `/deployments/${DEPLOYMENT}/volumes/${name}`,
      headers: AUTH_HEADERS,
    });

  it("detaches the volume, cleans up unreferenced BYO volume doc, and unmounts on running jobs", async () => {
    const jobA = "A".repeat(44);
    const jobB = "B".repeat(44);
    db.jobs.find.mockReturnValue({
      toArray: async () => [
        { job: jobA, node: NODE },
        { job: jobB, node: NODE },
      ],
    });

    const res = await detach();

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      name: "datasets",
      jobs: [
        { job: jobA, node: NODE, status: "unmounted", flushed: true },
        { job: jobB, node: NODE, status: "not_mounted" },
      ],
    });
    expect(db.deployment_volumes.deleteOne).toHaveBeenCalledWith(
      { deployment: DEPLOYMENT, name: "datasets" },
      expect.anything()
    );
    expect(db.volumes.deleteMany).toHaveBeenCalledWith(
      { id: { $in: ["vol-1"] }, provider: "byo" },
      expect.anything()
    );
    expect(spawned).toEqual([
      {
        vault: VAULT_KEY,
        operation: "unmount",
        name: "datasets",
        jobs: [
          { job: jobA, node: NODE },
          { job: jobB, node: NODE },
        ],
      },
    ]);
    expect(db.events.insertOne).toHaveBeenCalledWith(expect.objectContaining({ type: "VOLUME_DETACHED" }));
  });

  it("refuses detachment with 409 while the active revision's ops still mount the volume", async () => {
    db.revisions.findOne.mockResolvedValue({
      job_definition: {
        version: "0.1",
        ops: [
          {
            type: "container/run",
            id: "trainer",
            args: { image: "img", volumes: [{ name: "datasets", dest: "/data" }] },
          },
        ],
      },
    });

    const res = await detach("datasets");

    expect(res.statusCode).toBe(409);
    expect(db.deployment_volumes.deleteOne).not.toHaveBeenCalled();
    expect(spawned).toHaveLength(0);
  });

  it("still returns 200 with per-job failures when the worker fails after detaching", async () => {
    const jobA = "A".repeat(44);
    db.jobs.find.mockReturnValue({ toArray: async () => [{ job: jobA, node: NODE }] });
    workerFailure.message = "worker failed";

    const res = await detach();

    expect(res.statusCode).toBe(200);
    expect(res.json().jobs).toEqual([{ job: jobA, node: NODE, status: "failed", error: "worker failed" }]);
  });

  it("returns 404 when the volume is not attached", async () => {
    db.deployment_volumes.findOne.mockResolvedValue(null);

    const res = await detach("missing");

    expect(res.statusCode).toBe(404);
    expect(db.volumes.deleteMany).not.toHaveBeenCalled();
    expect(spawned).toHaveLength(0);
  });
});
