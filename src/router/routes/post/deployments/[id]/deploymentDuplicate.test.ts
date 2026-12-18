import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fastify, { type FastifyInstance, type InjectOptions, type RouteHandler } from "fastify";
import type { WithId } from "mongodb";

const pin = vi.fn(async () => "QmDuplicate");
const withTransaction = vi.fn(async <T>(fn: (session: unknown) => Promise<T>) => fn({ id: "tx" }));
vi.mock("../../../../../kit/index.js", () => ({ getKit: () => ({ ipfs: { pin } }) }));
vi.mock("../../../../../repositories/index.js", () => ({
  withTransaction: <T>(fn: (session: unknown) => Promise<T>) => withTransaction(fn),
}));
vi.mock("../../../../../config/index.js", () => ({
  getConfig: () => ({
    confidential_by_default: false,
    frps_public_address: "node.k8s.test.nos.ci",
    default_minutes_before_timeout: 20,
  }),
}));
vi.mock("@solana/signers", () => ({
  generateKeyPairSigner: async () => ({ address: "D".repeat(44) }),
}));

import { addSchemas } from "../../../../schema/index.schema.js";
import { defaultEmptyBodyMiddleware } from "../../../../middleware/defaultEmptyBody.js";
import { DeploymentDuplicateSchema } from "../../../../schema/post/deployments/[id]/deploymentDuplicate.schema.js";
import { deploymentDuplicateHandler } from "./deploymentDuplicate.js";
import { decorateReplyLocals } from "../../../../testing/decorateReplyLocals.js";

import type { DeploymentDocument } from "../../../../../types/index.js";

const OWNER = "1".repeat(44);
const SOURCE = "2".repeat(44);
const VAULT = "3".repeat(44);
const MARKET = "4".repeat(44);
const NEW_ID = "D".repeat(44);
const AUTH_HEADERS = { "x-user-id": OWNER, authorization: "sig" };

const DEFINITION = {
  version: "0.1",
  type: "container",
  deployment_id: SOURCE,
  meta: { trigger: "deployment-manager" },
  ops: [{ type: "container/run", id: "web", args: { image: "img", expose: 8080 } }],
};

const source = {
  id: SOURCE,
  vault: VAULT,
  market: MARKET,
  owner: OWNER,
  name: "orig",
  status: "ARCHIVED",
  strategy: "INFINITE",
  replicas: 2,
  timeout: 120,
  rotation_time: 30,
  endpoints: [{ opId: "web", port: 8080, url: "https://old.example", online: true }],
  active_revision: 3,
  confidential: false,
  created_at: new Date("2025-01-01T00:00:00Z"),
  updated_at: new Date("2025-01-02T00:00:00Z"),
} as unknown as WithId<DeploymentDocument>;

const setDeployment: RouteHandler<{ Params: { deployment: string } }> = async (_req, res) => {
  res.locals.deployment = source;
};

const db = {
  revisions: { findOne: vi.fn(), insertOne: vi.fn() },
  deployments: { insertOne: vi.fn(), updateOne: vi.fn() },
  deployment_volumes: { find: vi.fn(), insertMany: vi.fn() },
  volumes: { find: vi.fn(), insertMany: vi.fn() },
};

async function buildServer(): Promise<FastifyInstance> {
  const server = fastify({ logger: false, ajv: { customOptions: { coerceTypes: false } } });
  addSchemas(server);

  decorateReplyLocals(server, db);

  server.post(
    "/deployments/:deployment/duplicate",
    {
      schema: DeploymentDuplicateSchema,
      preValidation: [defaultEmptyBodyMiddleware],
      preHandler: [setDeployment],
    },
    deploymentDuplicateHandler
  );
  await server.ready();
  return server;
}

describe("POST /deployments/:deployment/duplicate", () => {
  let server: FastifyInstance;

  beforeEach(async () => {
    pin.mockClear();
    db.revisions.findOne.mockReset().mockResolvedValue({ revision: 3, job_definition: DEFINITION });
    db.revisions.insertOne.mockReset().mockResolvedValue({ acknowledged: true });
    db.deployments.insertOne.mockReset().mockResolvedValue({ acknowledged: true });
    db.deployments.updateOne.mockReset().mockResolvedValue({ acknowledged: true });
    db.deployment_volumes.find.mockReset().mockReturnValue({ sort: () => ({ toArray: async () => [] }) });
    db.deployment_volumes.insertMany.mockReset().mockResolvedValue({ acknowledged: true });
    db.volumes.find.mockReset().mockReturnValue({ toArray: async () => [] });
    db.volumes.insertMany.mockReset().mockResolvedValue({ acknowledged: true });
    server = await buildServer();
  });

  afterEach(async () => {
    await server.close();
  });

  const duplicate = (payload?: InjectOptions["payload"]) =>
    server.inject({
      method: "POST",
      url: `/deployments/${SOURCE}/duplicate`,
      headers: AUTH_HEADERS,
      ...(payload !== undefined && { payload }),
    });

  it("creates a DRAFT copy from the source's active revision and returns it", async () => {
    const res = await duplicate();

    expect(res.statusCode).toBe(200);
    expect(db.revisions.findOne).toHaveBeenCalledWith({ deployment: SOURCE, revision: 3 });

    const body = res.json();
    expect(body).toMatchObject({
      id: NEW_ID,
      name: "orig (copy)",
      vault: VAULT,
      market: MARKET,
      owner: OWNER,
      status: "DRAFT",
      strategy: "INFINITE",
      replicas: 2,
      timeout: 120,
      rotation_time: 30,
      confidential: false,
      active_revision: 1,
      active_jobs: 0,
    });
    // Endpoints are derived for the NEW id, and start offline.
    expect(body.endpoints).toHaveLength(1);
    expect(body.endpoints[0]).toMatchObject({ opId: "web", port: 8080, online: false });
    expect(body.endpoints[0].url).not.toBe("https://old.example");
  });

  it("persists revision 1 for the new deployment before the deployment itself", async () => {
    await duplicate();

    expect(db.revisions.insertOne).toHaveBeenCalledWith(
      expect.objectContaining({
        revision: 1,
        deployment: NEW_ID,
        ipfs_definition_hash: "QmDuplicate",
        job_definition: expect.objectContaining({ deployment_id: NEW_ID }),
      }),
      { session: { id: "tx" } }
    );
    expect(db.deployments.insertOne).toHaveBeenCalledWith(
      expect.objectContaining({ id: NEW_ID, status: "DRAFT", active_revision: 1 }),
      { session: { id: "tx" } }
    );
    expect(db.revisions.insertOne.mock.invocationCallOrder[0]).toBeLessThan(
      db.deployments.insertOne.mock.invocationCallOrder[0]
    );
  });

  it("leaves the copy as a DRAFT when autostart is not requested", async () => {
    await duplicate();

    expect(db.deployments.updateOne).not.toHaveBeenCalled();
  });

  it("starts the copy right away with autostart, after inserting it as a DRAFT", async () => {
    const res = await duplicate({ autostart: true });

    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe("STARTING");
    expect(db.deployments.insertOne).toHaveBeenCalledWith(expect.objectContaining({ status: "DRAFT" }), {
      session: { id: "tx" },
    });
    expect(db.deployments.updateOne).toHaveBeenCalledWith(
      { id: NEW_ID, owner: OWNER },
      // A start always opens a new run (see startDeploymentUpdate).
      { $set: { status: "STARTING", updated_at: expect.any(Date) }, $inc: { run: 1 } },
      { session: { id: "tx" } }
    );
    expect(db.deployments.insertOne.mock.invocationCallOrder[0]).toBeLessThan(
      db.deployments.updateOne.mock.invocationCallOrder[0]
    );
  });

  it("names the copy from the body when a name is given", async () => {
    const res = await duplicate({ name: "renamed" });

    expect(res.statusCode).toBe(200);
    expect(res.json().name).toBe("renamed");
    expect(db.deployments.insertOne).toHaveBeenCalledWith(expect.objectContaining({ name: "renamed" }), {
      session: { id: "tx" },
    });
  });

  it("places the copy on the market from the body when a market is given", async () => {
    const OTHER_MARKET = "5".repeat(44);
    const res = await duplicate({ market: OTHER_MARKET });

    expect(res.statusCode).toBe(200);
    expect(res.json().market).toBe(OTHER_MARKET);
    expect(db.deployments.insertOne).toHaveBeenCalledWith(expect.objectContaining({ market: OTHER_MARKET }), {
      session: { id: "tx" },
    });
  });

  it("rejects an empty market", async () => {
    const res = await duplicate({ market: "" });

    expect(res.statusCode).toBe(400);
    expect(db.deployments.insertOne).not.toHaveBeenCalled();
  });

  it("rejects an empty name", async () => {
    const res = await duplicate({ name: "" });

    expect(res.statusCode).toBe(400);
    expect(db.deployments.insertOne).not.toHaveBeenCalled();
  });

  it("rejects a non-string name", async () => {
    const res = await duplicate({ name: 42 });

    expect(res.statusCode).toBe(400);
    expect(db.deployments.insertOne).not.toHaveBeenCalled();
  });

  it("accepts an empty body too", async () => {
    const res = await duplicate({});

    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe("DRAFT");
  });

  it("rejects a non-boolean autostart", async () => {
    const res = await duplicate({ autostart: "yes" });

    expect(res.statusCode).toBe(400);
    expect(db.deployments.insertOne).not.toHaveBeenCalled();
  });

  it("fails cleanly when the source's active revision is missing", async () => {
    db.revisions.findOne.mockResolvedValue(null);

    const res = await duplicate();

    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ error: "Failed to duplicate deployment." });
    expect(db.deployments.insertOne).not.toHaveBeenCalled();
  });

  it("clones the source deployment's attached volumes atomically inside the transaction", async () => {
    db.deployment_volumes.find.mockReturnValue({
      sort: () => ({
        toArray: async () => [
          { deployment: SOURCE, owner: OWNER, name: "datasets", volume_id: "vol-src" },
        ],
      }),
    });
    db.volumes.find.mockReturnValue({
      toArray: async () => [
        {
          id: "vol-src",
          owner: OWNER,
          provider: "byo",
          type: "s3",
          config: { bucket: "b", iam: { region: "us-east-1", access_key_id: "k", secret_access_key: "s" } },
        },
      ],
    });

    const res = await duplicate();

    expect(res.statusCode).toBe(200);
    expect(db.volumes.insertMany).toHaveBeenCalledWith(
      [expect.objectContaining({ owner: OWNER, provider: "byo", type: "s3" })],
      { session: { id: "tx" } }
    );
    expect(db.deployment_volumes.insertMany).toHaveBeenCalledWith(
      [expect.objectContaining({ deployment: NEW_ID, name: "datasets" })],
      { session: { id: "tx" } }
    );
  });

  it("preserves s3_volume_names on revision 1 so rollback validation still applies to the copy", async () => {
    const defWithVolume = {
      ...DEFINITION,
      ops: [
        {
          type: "container/run",
          id: "web",
          args: { image: "img", expose: 8080, volumes: [{ name: "datasets", dest: "/data" }] },
        },
      ],
    };
    db.revisions.findOne.mockResolvedValue({
      revision: 3,
      job_definition: defWithVolume,
      s3_volume_names: ["datasets"],
    });

    const res = await duplicate();

    expect(res.statusCode).toBe(200);
    expect(db.revisions.insertOne).toHaveBeenCalledWith(
      expect.objectContaining({
        revision: 1,
        deployment: NEW_ID,
        s3_volume_names: ["datasets"],
      }),
      { session: { id: "tx" } }
    );
  });
});
