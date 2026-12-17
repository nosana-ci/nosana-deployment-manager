import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fastify, { type FastifyInstance } from "fastify";
import { JobState as KitJobState } from "@nosana/kit";

import { addSchemas } from "../../../../schema/index.schema.js";
import { JobDefinitionHandlerSchema } from "../../../../schema/get/jobs/[id]/jobDefinition.schema.js";
import { skipSwaggerValidation } from "../../../../validators/index.js";
import { decorateReplyLocals } from "../../../../testing/decorateReplyLocals.js";
import { DeploymentStatus, JobState } from "../../../../../types/index.js";

const scheduleTask = vi.fn();
vi.mock("../../../../../tasks/scheduleTask.js", () => ({
  scheduleTask: (...a: unknown[]) => scheduleTask(...a),
}));

import { jobDefinitionHandler } from "./jobDefinition.js";

const JOB = "4".repeat(44);
const DEPLOYMENT = "2".repeat(44);

const definition = (image: string) => ({
  version: "0.1",
  type: "container",
  ops: [{ type: "container/run", id: "app", args: { image } }],
});

type Db = {
  jobs: { findOne: ReturnType<typeof vi.fn>; updateOne: ReturnType<typeof vi.fn> };
  deployments: { findOne: ReturnType<typeof vi.fn> };
  revisions: { findOne: ReturnType<typeof vi.fn> };
  deployment_volumes: { find: ReturnType<typeof vi.fn> };
  volumes: { find: ReturnType<typeof vi.fn> };
};

function dbWith(
  jobRevision: number,
  activeRevision: number,
  attached: { bindings?: unknown[]; volumes?: unknown[]; state?: JobState } = {}
): Db {
  return {
    jobs: {
      findOne: vi.fn(async () => ({
        job: JOB,
        deployment: DEPLOYMENT,
        revision: jobRevision,
        state: attached.state ?? JobState.RUNNING,
      })),
      updateOne: vi.fn(async () => ({})),
    },
    deployments: {
      findOne: vi.fn(async () => ({
        active_revision: activeRevision,
        ssh_public_keys: [],
        status: DeploymentStatus.RUNNING,
      })),
    },
    revisions: {
      findOne: vi.fn(async ({ revision }: { revision: number }) => ({ revision, job_definition: definition(`image:${revision}`) })),
    },
    deployment_volumes: {
      find: vi.fn(() => ({ sort: () => ({ toArray: async () => attached.bindings ?? [] }) })),
    },
    volumes: {
      find: vi.fn(() => ({ toArray: async () => attached.volumes ?? [] })),
    },
  };
}

let server: FastifyInstance;

async function serve(db: Db, onchainJobState?: KitJobState) {
  server = fastify({ logger: false });
  addSchemas(server);
  decorateReplyLocals(server, db);
  if (onchainJobState !== undefined) {
    server.addHook("preHandler", async (_req, res) => {
      res.locals.onchainJobState = onchainJobState;
    });
  }
  server.get(
    "/jobs/:job/job-definition",
    { schema: JobDefinitionHandlerSchema, serializerCompiler: skipSwaggerValidation },
    jobDefinitionHandler
  );
  await server.ready();
  // The job host middleware, mounted with the router, is what checks this header.
  return server.inject({ method: "GET", url: `/jobs/${JOB}/job-definition`, headers: { authorization: "node-sig" } });
}

afterEach(async () => {
  await server.close();
});

describe("jobDefinitionHandler", () => {
  let db: Db;

  beforeEach(() => {
    scheduleTask.mockReset().mockResolvedValue(true);
    db = dbWith(1, 2);
  });

  it("serves the deployment's active revision to a job listed for an older one, and records it on the job", async () => {
    const response = await serve(db);

    expect(response.statusCode).toBe(200);
    expect(response.json().ops[0].args.image).toBe("image:2");
    expect(db.revisions.findOne).toHaveBeenCalledWith({ deployment: DEPLOYMENT, revision: 2 });
    expect(db.jobs.updateOne).toHaveBeenCalledWith(
      { job: JOB, revision: 1 },
      { $set: { revision: 2, updated_at: expect.any(Date) } }
    );
  });

  it("writes nothing for a job already on the active revision", async () => {
    db = dbWith(2, 2);

    const response = await serve(db);

    expect(response.statusCode).toBe(200);
    expect(response.json().ops[0].args.image).toBe("image:2");
    expect(db.jobs.updateOne).not.toHaveBeenCalled();
  });

  it("is a 404 when the active revision is missing", async () => {
    db.revisions.findOne.mockResolvedValue(null);

    const response = await serve(db);

    expect(response.statusCode).toBe(404);
    expect(db.jobs.updateOne).not.toHaveBeenCalled();
  });

  it("merges decrypted deployment S3 volumes into the served job definition", async () => {
    db = dbWith(2, 2, {
      bindings: [{ deployment: DEPLOYMENT, name: "datasets", volume_id: "vol-1" }],
      volumes: [
        {
          id: "vol-1",
          owner: "owner",
          provider: "byo",
          type: "s3",
          config: {
            bucket: "my-bucket/datasets",
            url: "https://r2.example.com",
            iam: { region: "auto", access_key_id: "key-1", secret_access_key: "secret-1" },
          },
        },
      ],
    });

    const response = await serve(db);

    expect(response.statusCode).toBe(200);
    expect(response.json().volumes).toEqual({
      datasets: {
        type: "s3",
        bucket: "my-bucket/datasets",
        url: "https://r2.example.com",
        IAM: { REGION: "auto", ACCESS_KEY_ID: "key-1", SECRET_ACCESS_KEY: "secret-1" },
      },
    });
    expect(scheduleTask).toHaveBeenCalledWith(
      undefined,
      "SYNC_VOLUMES",
      DEPLOYMENT,
      DeploymentStatus.RUNNING,
      expect.any(Date),
      { job: JOB, idempotent: true }
    );
  });

  it.each([JobState.COMPLETED, JobState.STOPPED])(
    "returns 403 and never serves the definition or S3 credentials for an ended (%s) job in DB",
    async (state) => {
      db = dbWith(2, 2, {
        state,
        bindings: [{ deployment: DEPLOYMENT, name: "datasets", volume_id: "vol-1" }],
      });

      const response = await serve(db);

      expect(response.statusCode).toBe(403);
      expect(response.json()).toEqual({ error: "Job is no longer running." });
      expect(db.deployment_volumes.find).not.toHaveBeenCalled();
      expect(db.revisions.findOne).not.toHaveBeenCalled();
    }
  );

  it.each([KitJobState.COMPLETED, KitJobState.STOPPED])(
    "returns 403 when the live on-chain job state is ended (%s), even before DB syncs",
    async (onchainState) => {
      db = dbWith(2, 2, { state: JobState.RUNNING });

      const response = await serve(db, onchainState);

      expect(response.statusCode).toBe(403);
      expect(response.json()).toEqual({ error: "Job is no longer running." });
      expect(db.deployment_volumes.find).not.toHaveBeenCalled();
    }
  );

  it("still serves the definition and volumes when on-chain is RUNNING while DB has not synced from QUEUED yet", async () => {
    db = dbWith(2, 2, {
      state: JobState.QUEUED,
      bindings: [{ deployment: DEPLOYMENT, name: "datasets", volume_id: "vol-1" }],
      volumes: [
        {
          id: "vol-1",
          owner: "owner",
          provider: "byo",
          type: "s3",
          config: {
            bucket: "my-bucket/datasets",
            iam: { region: "auto", access_key_id: "key-1", secret_access_key: "secret-1" },
          },
        },
      ],
    });

    const response = await serve(db, KitJobState.RUNNING);

    expect(response.statusCode).toBe(200);
    expect(response.json().volumes).toHaveProperty("datasets");
  });
});
