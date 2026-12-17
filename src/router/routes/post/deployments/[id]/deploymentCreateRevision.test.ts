import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fastify, { type FastifyInstance, type RouteHandler } from "fastify";
import type { WithId } from "mongodb";

import { deploymentCreateRevisionHandler } from "./deploymentCreateRevision.js";
import { decorateReplyLocals } from "../../../../testing/decorateReplyLocals.js";

import type { DeploymentDocument } from "../../../../../types/index.js";

const createNewDeploymentRevision = vi.fn();
const withTransaction = vi.fn(async <T>(fn: (session: unknown) => Promise<T>) => fn({ id: "tx" }));
vi.mock("../create/deploymentCreate.factory.js", () => ({
  createNewDeploymentRevision: (...a: unknown[]) => createNewDeploymentRevision(...a),
}));
vi.mock("../../../../../repositories/index.js", () => ({
  withTransaction: <T>(fn: (session: unknown) => Promise<T>) => withTransaction(fn),
}));

const OWNER = "1".repeat(44);
const DEPLOYMENT = "2".repeat(44);
const VAULT = "3".repeat(44);
const AUTH_HEADERS = { "x-user-id": OWNER, authorization: "sig" };
const DEFINITION = { version: "0.1", type: "container", ops: [] };

// Rolled back: revision 2 is active while revision 3 exists.
const deploymentDoc = { id: DEPLOYMENT, vault: VAULT, active_revision: 2, confidential: false };
const setDeployment: RouteHandler<{ Params: { deployment: string } }> = async (_req, res) => {
  res.locals.deployment = deploymentDoc as unknown as WithId<DeploymentDocument>;
};

const db = {
  revisions: { findOne: vi.fn(), insertOne: vi.fn(), deleteOne: vi.fn(), find: vi.fn() },
  deployments: { updateOne: vi.fn() },
  volumes: { insertOne: vi.fn(), updateOne: vi.fn() },
  deployment_volumes: { findOne: vi.fn(), insertOne: vi.fn(), updateOne: vi.fn() },
};

async function buildServer(): Promise<FastifyInstance> {
  const server = fastify({ logger: false });

  decorateReplyLocals(server, db);

  server.post("/deployments/:deployment/create-revision", { preHandler: [setDeployment] }, deploymentCreateRevisionHandler);
  await server.ready();
  return server;
}

describe("POST /deployments/:deployment/create-revision", () => {
  let server: FastifyInstance;

  beforeEach(async () => {
    deploymentDoc.confidential = false;
    withTransaction.mockClear();
    createNewDeploymentRevision.mockReset().mockImplementation(async (latest: number) => ({
      revision: { revision: latest + 1, deployment: DEPLOYMENT, ipfs_definition_hash: "Qm", job_definition: DEFINITION, created_at: new Date() },
      endpoints: [],
      s3_volumes: {},
    }));
    db.revisions.findOne.mockReset().mockResolvedValue({ revision: 3 });
    db.revisions.insertOne.mockReset().mockResolvedValue({ acknowledged: true });
    db.revisions.deleteOne.mockReset().mockResolvedValue({ acknowledged: true });
    db.revisions.find.mockReset().mockReturnValue({ toArray: async () => [] });
    db.deployments.updateOne.mockReset().mockResolvedValue({ acknowledged: true, matchedCount: 1 });
    db.volumes.insertOne.mockReset().mockResolvedValue({ acknowledged: true });
    db.volumes.updateOne.mockReset().mockResolvedValue({ acknowledged: true });
    db.deployment_volumes.findOne.mockReset().mockResolvedValue(null);
    db.deployment_volumes.insertOne.mockReset().mockResolvedValue({ acknowledged: true });
    db.deployment_volumes.updateOne.mockReset().mockResolvedValue({ acknowledged: true });
    server = await buildServer();
  });

  afterEach(async () => {
    await server.close();
  });

  const create = (payload: object = DEFINITION) =>
    server.inject({
      method: "POST",
      url: `/deployments/${DEPLOYMENT}/create-revision`,
      headers: AUTH_HEADERS,
      payload,
    });

  it("numbers the revision after the highest one there is, not the active one (after a rollback)", async () => {
    const res = await create();

    expect(res.statusCode).toBe(200);
    expect(db.revisions.findOne).toHaveBeenCalledWith(
      { deployment: DEPLOYMENT },
      { sort: { revision: -1 }, projection: { revision: 1 } }
    );
    expect(createNewDeploymentRevision.mock.calls[0][0]).toBe(3);
    expect(db.revisions.insertOne).toHaveBeenCalledWith(
      expect.objectContaining({ revision: 4 }),
      { session: { id: "tx" } }
    );
    expect(res.json()).toMatchObject({ active_revision: 4 });
  });

  it("answers 404 and aborts the transaction when the deployment went away", async () => {
    db.deployments.updateOne.mockResolvedValue({ acknowledged: true, matchedCount: 0 });

    const res = await create();

    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: "Deployment not found." });
    expect(withTransaction).toHaveBeenCalledOnce();
  });

  it("rejects S3 volumes in a new revision on a non-confidential deployment", async () => {
    const res = await create({
      ...DEFINITION,
      volumes: {
        data: { type: "s3", bucket: "b", IAM: { REGION: "us-east-1", ACCESS_KEY_ID: "ak", SECRET_ACCESS_KEY: "sk" } },
      },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().error).toContain("confidential");
    expect(db.revisions.insertOne).not.toHaveBeenCalled();
  });

  it("upserts extracted S3 volumes inside the transaction before activating the revision", async () => {
    deploymentDoc.confidential = true;
    const s3 = { type: "s3" as const, bucket: "b", IAM: { REGION: "us-east-1", ACCESS_KEY_ID: "ak", SECRET_ACCESS_KEY: "sk" } };
    createNewDeploymentRevision.mockResolvedValueOnce({
      revision: { revision: 4, deployment: DEPLOYMENT, ipfs_definition_hash: "Qm", job_definition: DEFINITION, created_at: new Date() },
      endpoints: [],
      s3_volumes: { data: s3 },
    });

    const res = await create({ ...DEFINITION, volumes: { data: s3 } });

    expect(res.statusCode).toBe(200);
    expect(db.volumes.insertOne).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "byo", type: "s3" }),
      { session: { id: "tx" } }
    );
    expect(db.deployment_volumes.insertOne).toHaveBeenCalledWith(
      expect.objectContaining({ deployment: DEPLOYMENT, name: "data" }),
      { session: { id: "tx" } }
    );
    // Volumes must be persisted BEFORE deployments.updateOne flips active_revision.
    expect(db.deployment_volumes.insertOne.mock.invocationCallOrder[0]).toBeLessThan(
      db.deployments.updateOne.mock.invocationCallOrder[0]
    );
  });
});
