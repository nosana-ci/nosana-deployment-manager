import { address, isAddress } from "@solana/addresses";

import type { RouteHandler } from "fastify";

import { isSignedBy } from "./isSignedBy.js";

import type { HeadersSchema } from "../../schema/index.schema.js";

/**
 * Admits a request signed by the wallet in `x-user-id` over `loginMessage`.
 * The message is public: what matters is that a user's wallet never signs it
 * for anyone else. Signatures over other messages, such as the job address a
 * node receives, must never log anyone in.
 */
export const createAuthMiddleware = (loginMessage: string): RouteHandler<{
  Headers: HeadersSchema;
}> => async (req, res) => {
  const userId = req.headers["x-user-id"];
  const authToken = req.headers["authorization"];

  if (typeof userId !== "string" || typeof authToken !== "string" || !isAddress(userId)) {
    res.status(401).send("Unauthorized, missing or invalid headers");
    return;
  }

  if (!isSignedBy(req.headers, address(userId), loginMessage)) {
    res.status(401).send("Unauthorized");
    return;
  }
};
