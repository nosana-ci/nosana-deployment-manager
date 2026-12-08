import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fastify, { type FastifyInstance } from "fastify";

import { addSchemas } from "../../../../schema/index.schema.js";
import { JobDefinitionHandlerSchema } from "../../../../schema/get/jobs/[id]/jobDefinition.schema.js";
import { skipSwaggerValidation } from "../../../../validators/index.js";
import { decorateReplyLocals } from "../../../../testing/decorateReplyLocals.js";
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
};

function dbWith(jobRevision: number, activeRevision: number): Db {
  return {
    jobs: {
      findOne: vi.fn(async () => ({ job: JOB, deployment: DEPLOYMENT, revision: jobRevision })),
      updateOne: vi.fn(async () => ({})),
    },
    deployments: { findOne: vi.fn(async () => ({ active_revision: activeRevision, ssh_public_keys: [] })) },
    revisions: {
      findOne: vi.fn(async ({ revision }: { revision: number }) => ({ revision, job_definition: definition(`image:${revision}`) })),
    },
  };
}

let server: FastifyInstance;

async function serve(db: Db) {
  server = fastify({ logger: false });
  addSchemas(server);
  decorateReplyLocals(server, db);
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
});
