import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fastify, { type FastifyInstance, type RouteHandler } from "fastify";
import type { WithId } from "mongodb";

import { addSchemas } from "../../../../schema/index.schema.js";
import { DeploymentUpdateActiveRevisionSchema } from "../../../../schema/patch/deployments/[id]/deploymentUpdateActiveRevision.schema.js";
import { deploymentUpdateActiveRevisionHandler } from "./deploymentUpdateActiveRevision.js";
import { decorateReplyLocals } from "../../../../testing/decorateReplyLocals.js";

import type { DeploymentDocument } from "../../../../../types/index.js";

const pin = vi.fn(async () => "QmRepinned");
vi.mock("../../../../../kit/index.js", () => ({ getKit: () => ({ ipfs: { pin } }) }));

const OWNER = "1".repeat(44);
const DEPLOYMENT = "2".repeat(44);
const VAULT = "3".repeat(44);
const AUTH_HEADERS = { "x-user-id": OWNER, authorization: "sig" };
const KEY_A = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIB0XqCL4vLIsYRvd5VmtbOJ8IEKDJpjaVWQ5lmxWVTq5 a";

const DEFINITION = { version: "0.1", type: "container", ops: [] };

const deploymentDoc: {
  id: string;
  vault: string;
  active_revision: number;
  confidential: boolean;
  ssh_public_keys?: string[];
  endpoints?: unknown[];
} = { id: DEPLOYMENT, vault: VAULT, active_revision: 2, confidential: false, endpoints: [] };

const setDeployment: RouteHandler<{ Params: { deployment: string } }> = async (_req, res) => {
  res.locals.deployment = deploymentDoc as unknown as WithId<DeploymentDocument>;
};

const db = {
  revisions: { findOne: vi.fn(), updateOne: vi.fn() },
  deployments: { updateOne: vi.fn() },
  deployment_volumes: { find: vi.fn() },
};

/** The deployment's volume bindings, as the `deployment_volumes` cursor returns them. */
function bindings(list: Array<{ name: string; ops?: Array<{ id: string; target: string }> }>) {
  return { sort: () => ({ toArray: async () => list }) };
}

async function buildServer(): Promise<FastifyInstance> {
  const server = fastify({ logger: false, ajv: { customOptions: { coerceTypes: false } } });
  addSchemas(server);

  decorateReplyLocals(server, db);

  server.patch(
    "/deployments/:deployment/update-active-revision",
    { schema: DeploymentUpdateActiveRevisionSchema, preHandler: [setDeployment] },
    deploymentUpdateActiveRevisionHandler
  );
  await server.ready();
  return server;
}

describe("PATCH /deployments/:deployment/update-active-revision", () => {
  let server: FastifyInstance;

  beforeEach(async () => {
    pin.mockClear();
    deploymentDoc.confidential = false;
    deploymentDoc.ssh_public_keys = undefined;
    db.revisions.findOne.mockReset().mockResolvedValue({ revision: 1, job_definition: DEFINITION });
    db.revisions.updateOne.mockReset().mockResolvedValue({ acknowledged: true });
    db.deployments.updateOne.mockReset().mockResolvedValue({ acknowledged: true, matchedCount: 1 });
    db.deployment_volumes.find.mockReset().mockReturnValue(bindings([]));
    server = await buildServer();
  });

  afterEach(async () => {
    await server.close();
  });

  const activate = (active_revision = 1) =>
    server.inject({
      method: "PATCH",
      url: `/deployments/${DEPLOYMENT}/update-active-revision`,
      headers: AUTH_HEADERS,
      payload: { active_revision },
    });

  it("re-pins the activated revision against the deployment's current keys", async () => {
    deploymentDoc.ssh_public_keys = [KEY_A];

    const res = await activate();

    expect(res.statusCode).toBe(200);
    expect(pin).toHaveBeenCalledWith({ ...DEFINITION, ssh: { public_keys: [KEY_A] } });
    expect(db.revisions.updateOne).toHaveBeenCalledWith(
      { deployment: DEPLOYMENT, revision: 1 },
      { $set: { ipfs_definition_hash: "QmRepinned" } }
    );
    // Keys unchanged — the deployment's ssh field is not rewritten.
    expect(db.deployments.updateOne).toHaveBeenCalledWith(
      expect.anything(),
      {
        $set: {
          active_revision: 1,
          endpoints: [],
          updated_at: expect.any(Date),
        },
      }
    );
  });

  it("refreshes a stale pin back to the bare definition after keys were revoked", async () => {
    // No keys on the deployment; the revision's stored hash may still embed the
    // set that existed when it was written — activation re-pins it clean.
    const res = await activate();

    expect(res.statusCode).toBe(200);
    expect(pin).toHaveBeenCalledWith(DEFINITION);
    expect(db.revisions.updateOne).toHaveBeenCalledWith(
      { deployment: DEPLOYMENT, revision: 1 },
      { $set: { ipfs_definition_hash: "QmRepinned" } }
    );
  });

  it("leaves a confidential revision's pin entirely untouched", async () => {
    deploymentDoc.confidential = true;

    const res = await activate();

    expect(res.statusCode).toBe(200);
    expect(pin).not.toHaveBeenCalled();
    expect(db.revisions.updateOne).not.toHaveBeenCalled();
  });

  it("rejects activating the active revision without re-pinning it", async () => {
    db.revisions.findOne.mockResolvedValue({ revision: 2, job_definition: DEFINITION });

    const res = await activate(2);

    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: "The specified revision is already active." });
    expect(pin).not.toHaveBeenCalled();
    expect(db.revisions.updateOne).not.toHaveBeenCalled();
    expect(db.deployments.updateOne).not.toHaveBeenCalled();
  });

  it("answers 400, not 200, when a concurrent request activated it first", async () => {
    db.deployments.updateOne.mockResolvedValue({ acknowledged: true, matchedCount: 0 });

    const res = await activate();

    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: "The specified revision is already active." });
  });

  it("rejects an unknown revision", async () => {
    db.revisions.findOne.mockResolvedValue(null);

    const res = await activate(9);

    expect(res.statusCode).toBe(400);
    expect(pin).not.toHaveBeenCalled();
    expect(db.deployments.updateOne).not.toHaveBeenCalled();
  });

  it("returns 409 when rolling back to a revision whose required S3 volume was detached", async () => {
    deploymentDoc.confidential = true;
    db.revisions.findOne.mockResolvedValue({
      revision: 1,
      job_definition: DEFINITION,
      s3_volume_names: ["datasets", "models"],
    });
    db.deployment_volumes.find.mockReturnValue(bindings([{ name: "datasets" }]));

    const res = await activate(1);

    expect(res.statusCode).toBe(409);
    expect(res.json().error).toContain("models");
    expect(db.deployments.updateOne).not.toHaveBeenCalled();
  });

  it("allows rolling back when all required S3 volumes are still attached", async () => {
    deploymentDoc.confidential = true;
    db.revisions.findOne.mockResolvedValue({
      revision: 1,
      job_definition: DEFINITION,
      s3_volume_names: ["datasets"],
    });
    db.deployment_volumes.find.mockReturnValue(bindings([{ name: "datasets" }]));

    const res = await activate(1);

    expect(res.statusCode).toBe(200);
    expect(db.deployments.updateOne).toHaveBeenCalledOnce();
  });

  describe("checks the deployment's volumes against the revision it activates", () => {
    const LOCAL_CACHE_DEFINITION = {
      version: "0.1",
      type: "container",
      volumes: { cache: { type: "local" } },
      ops: [
        {
          type: "container/run",
          id: "app",
          args: { image: "img", volumes: [{ name: "cache", dest: "/data" }] },
        },
      ],
    };

    beforeEach(() => {
      deploymentDoc.confidential = true;
      db.revisions.findOne.mockResolvedValue({ revision: 1, job_definition: LOCAL_CACHE_DEFINITION });
    });

    it.each([
      ["overlaps a volume the revision mounts itself", [{ name: "logs", ops: [{ id: "app", target: "/data/logs" }] }], /overlaps/],
      ["shares its name with a local volume of the revision", [{ name: "cache", ops: [{ id: "app", target: "/srv" }] }], /another type/],
      [
        "would take the job over the per-job cap",
        Array.from({ length: 11 }, (_, index) => ({ name: `s3-${index}`, ops: [{ id: "app", target: `/s3-${index}` }] })),
        /Maximum of 10/,
      ],
    ])("refuses with 400 when an attached volume %s", async (_case, attached, message) => {
      db.deployment_volumes.find.mockReturnValue(bindings(attached));

      const res = await activate(1);

      expect(res.statusCode).toBe(400);
      expect(res.json().error).toMatch(message);
      expect(db.deployments.updateOne).not.toHaveBeenCalled();
    });

    it("activates it when the attached volumes fit beside the revision's own", async () => {
      db.deployment_volumes.find.mockReturnValue(bindings([{ name: "logs", ops: [{ id: "app", target: "/logs" }] }]));

      const res = await activate(1);

      expect(res.statusCode).toBe(200);
    });
  });
});
