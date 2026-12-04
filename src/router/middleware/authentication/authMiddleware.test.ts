import { generateKeyPairSync, randomBytes } from "node:crypto";

import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import fastify, { type FastifyInstance } from "fastify";
import { createNosanaAuthorization, validateHeaders } from "@nosana/kit";
import { getAddressDecoder, type Address } from "@solana/addresses";

import { createAuthMiddleware } from "./authMiddleware.js";

vi.mock("../../../kit/index.js", () => ({
  getKit: () => ({ authorization: { validateHeaders } }),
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

const LOGIN_MESSAGE = "Test login";
const PROTECTED_URL = "/deployments";

describe("createAuthMiddleware", () => {
  let server: FastifyInstance;
  const user = createTestWallet();

  beforeAll(async () => {
    server = fastify({ logger: false });
    await server.register(async (scoped) => {
      scoped.addHook("onRequest", createAuthMiddleware(LOGIN_MESSAGE));
      scoped.get(PROTECTED_URL, async () => "reached");
    });
    await server.ready();
  });

  afterAll(async () => {
    await server.close();
  });

  const request = (headers: Record<string, string>) =>
    server.inject({ method: "GET", url: PROTECTED_URL, headers });

  it("admits the user's signature over the login message", async () => {
    const response = await request({ "x-user-id": user.address, authorization: await user.sign(LOGIN_MESSAGE) });
    expect(response.statusCode).toBe(200);
  });

  it("refuses the user's signature over another message, such as a job address", async () => {
    const job = getAddressDecoder().decode(randomBytes(32));
    const response = await request({ "x-user-id": user.address, authorization: await user.sign(job) });
    expect(response.statusCode).toBe(401);
  });

  it("refuses another wallet's signature", async () => {
    const response = await request({
      "x-user-id": user.address,
      authorization: await createTestWallet().sign(LOGIN_MESSAGE),
    });
    expect(response.statusCode).toBe(401);
  });

  it("refuses a malformed authorization header", async () => {
    const response = await request({ "x-user-id": user.address, authorization: "not-a-signature" });
    expect(response.statusCode).toBe(401);
  });

  it("refuses an x-user-id that is not an address", async () => {
    const response = await request({ "x-user-id": "nobody", authorization: await user.sign(LOGIN_MESSAGE) });
    expect(response.statusCode).toBe(401);
  });

  it("refuses a request without an authorization header", async () => {
    const response = await request({ "x-user-id": user.address });
    expect(response.statusCode).toBe(401);
  });
});
