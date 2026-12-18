import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fastify, { type FastifyInstance, type RouteHandler } from "fastify";
import type { WithId } from "mongodb";

import { addSchemas } from "../../../../schema/index.schema.js";
import { GetDeploymentVolumesSchema } from "../../../../schema/get/deployments/[id]/getDeploymentVolumes.schema.js";
import { decorateReplyLocals } from "../../../../testing/decorateReplyLocals.js";
import { getDeploymentVolumesHandler } from "./getDeploymentVolumes.js";
import { VolumeProvider, VolumeType, type DeploymentDocument } from "../../../../../types/index.js";

const OWNER = "1".repeat(44);
const DEPLOYMENT = "2".repeat(44);
const AUTH_HEADERS = { "x-user-id": OWNER, authorization: "sig" };

const setDeployment: RouteHandler<{ Params: { deployment: string } }> = async (_req, res) => {
  res.locals.deployment = { id: DEPLOYMENT, owner: OWNER, confidential: true } as unknown as WithId<DeploymentDocument>;
};

const db = {
  deployment_volumes: { find: vi.fn() },
  volumes: { find: vi.fn() },
};

async function buildServer(): Promise<FastifyInstance> {
  const server = fastify({ logger: false });
  addSchemas(server);
  decorateReplyLocals(server, db);
  server.get(
    "/deployments/:deployment/volumes",
    { schema: GetDeploymentVolumesSchema, preHandler: [setDeployment] },
    getDeploymentVolumesHandler
  );
  await server.ready();
  return server;
}

describe("GET /deployments/:deployment/volumes", () => {
  let server: FastifyInstance;

  beforeEach(async () => {
    db.deployment_volumes.find.mockReset().mockReturnValue({ sort: () => ({ toArray: async () => [] }) });
    db.volumes.find.mockReset().mockReturnValue({ toArray: async () => [] });
    server = await buildServer();
  });

  afterEach(async () => await server.close());

  it("returns redacted volume summaries without IAM credentials", async () => {
    const now = new Date("2026-12-17T00:00:00.000Z");
    db.deployment_volumes.find.mockReturnValue({
      sort: () => ({
        toArray: async () => [
          {
            deployment: DEPLOYMENT,
            owner: OWNER,
            name: "datasets",
            volume_id: "vol-1",
            ops: [{ id: "trainer", target: "datasets", readonly: false }],
            created_at: now,
            updated_at: now,
          },
        ],
      }),
    });
    db.volumes.find.mockReturnValue({
      toArray: async () => [
        {
          id: "vol-1",
          owner: OWNER,
          provider: VolumeProvider.BYO,
          type: VolumeType.S3,
          config: {
            bucket: "my-bucket/datasets",
            url: "https://r2.example.com",
            iam: { region: "auto", access_key_id: "enc-ak", secret_access_key: "enc-sk" },
          },
          created_at: now,
          updated_at: now,
        },
      ],
    });

    const res = await server.inject({
      method: "GET",
      url: `/deployments/${DEPLOYMENT}/volumes`,
      headers: AUTH_HEADERS,
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      volumes: [
        {
          id: "vol-1",
          name: "datasets",
          provider: "byo",
          type: "s3",
          bucket: "my-bucket/datasets",
          url: "https://r2.example.com",
          region: "auto",
          ops: [{ id: "trainer", target: "datasets", readonly: false }],
          created_at: "2026-12-17T00:00:00.000Z",
          updated_at: "2026-12-17T00:00:00.000Z",
        },
      ],
    });
    expect(res.body).not.toContain("enc-ak");
    expect(res.body).not.toContain("enc-sk");
  });
});
