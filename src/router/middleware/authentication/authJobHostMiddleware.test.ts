import { generateKeyPairSync, randomBytes } from "node:crypto";

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fastify, { type FastifyInstance } from "fastify";
import { createNosanaAuthorization, JobState, validateHeaders } from "@nosana/kit";
import { getAddressDecoder, type Address } from "@solana/addresses";

import { authJobHostMiddleware } from "./authJobHostMiddleware.js";

const { jobsGet } = vi.hoisted(() => ({ jobsGet: vi.fn() }));

vi.mock("../../../kit/index.js", () => ({
  getKit: () => ({ jobs: { get: jobsGet }, authorization: { validateHeaders } }),
}));

type TestWallet = { address: Address; sign: (message: string) => Promise<string> };

function createTestWallet(): TestWallet {
  const jwk = generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" });
  const publicKey = Buffer.from(jwk.x!, "base64url");
  const secretKey = new Uint8Array([...Buffer.from(jwk.d!, "base64url"), ...publicKey]);
  const authorization = createNosanaAuthorization(secretKey);
  return {
    address: getAddressDecoder().decode(publicKey),
    sign: (message) => authorization.generate(message, { skipCache: true }),
  };
}

function randomAddress(): Address {
  return getAddressDecoder().decode(randomBytes(32));
}

// A queued job's node field: an unset address (all-zero bytes).
const UNASSIGNED_NODE = getAddressDecoder().decode(new Uint8Array(32));

async function buildServer(): Promise<FastifyInstance> {
  const server = fastify({ logger: false });
  await server.register(async (scoped) => {
    scoped.addHook("onRequest", authJobHostMiddleware);
    scoped.get("/deployments/jobs/:job/job-definition", async () => "reached");
    scoped.post("/deployments/jobs/:job/results", async () => "reached");
  });
  await server.ready();
  return server;
}

describe("authJobHostMiddleware", () => {
  let server: FastifyInstance;
  const node = createTestWallet();
  const job = randomAddress();

  beforeEach(async () => {
    jobsGet.mockReset();
    jobsGet.mockResolvedValue({ state: JobState.RUNNING, node: node.address });
    server = await buildServer();
  });

  afterEach(async () => {
    await server.close();
  });

  it.each([
    `/deployments/jobs/${job}/job-definition`,
    `/deployments/jobs/${job}/job-definition?x=results`,
    `/deployments/%6Aobs/${job}/job-definition`,
    `/deployments/jobs/${job}/job-definition#results`,
  ])("refuses an unsigned request to %s", async (url) => {
    const response = await server.inject({ method: "GET", url });
    expect(response.statusCode).toBe(401);
  });

  it("serves the job definition to the job's node", async () => {
    const response = await server.inject({
      method: "GET",
      url: `/deployments/jobs/${job}/job-definition`,
      headers: { authorization: await node.sign(job) },
    });
    expect(response.statusCode).toBe(200);
  });

  it("takes results from the job's node after the job has ended", async () => {
    jobsGet.mockResolvedValue({ state: JobState.STOPPED, node: node.address });
    const response = await server.inject({
      method: "POST",
      url: `/deployments/jobs/${job}/results`,
      headers: { authorization: await node.sign(job) },
      payload: {},
    });
    expect(response.statusCode).toBe(200);
  });

  it("refuses a signature from a wallet that is not the job's node", async () => {
    const response = await server.inject({
      method: "GET",
      url: `/deployments/jobs/${job}/job-definition`,
      headers: { authorization: await createTestWallet().sign(job) },
    });
    expect(response.statusCode).toBe(401);
  });

  it("refuses the node's signature over another message", async () => {
    const response = await server.inject({
      method: "GET",
      url: `/deployments/jobs/${job}/job-definition`,
      headers: { authorization: await node.sign(randomAddress()) },
    });
    expect(response.statusCode).toBe(401);
  });

  it("refuses a malformed authorization header", async () => {
    const response = await server.inject({
      method: "GET",
      url: `/deployments/jobs/${job}/job-definition`,
      headers: { authorization: "not-a-signature" },
    });
    expect(response.statusCode).toBe(401);
  });

  it("admits no one to a queued job, whatever its signature", async () => {
    jobsGet.mockResolvedValue({ state: JobState.QUEUED, node: UNASSIGNED_NODE });
    const response = await server.inject({
      method: "GET",
      url: `/deployments/jobs/${job}/job-definition`,
      headers: { authorization: await node.sign(job) },
    });
    expect(response.statusCode).toBe(403);
  });
});
