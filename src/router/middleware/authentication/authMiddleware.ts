import { address, isAddress } from "@solana/addresses";

import type { RouteHandler } from "fastify";

import { isSignedBy } from "./isSignedBy.js";

import type { HeadersSchema } from "../../schema/index.schema.js";

/** Admits a request signed by the wallet in `x-user-id`. */
export const authMiddleware: RouteHandler<{
  Headers: HeadersSchema;
}> = async (req, res) => {
  const userId = req.headers["x-user-id"];
  const authToken = req.headers["authorization"];

  if (typeof userId !== "string" || typeof authToken !== "string" || !isAddress(userId)) {
    res.status(401).send("Unauthorized, missing or invalid headers");
    return;
  }

  if (!isSignedBy(req.headers, address(userId))) {
    res.status(401).send("Unauthorized");
    return;
  }
};
