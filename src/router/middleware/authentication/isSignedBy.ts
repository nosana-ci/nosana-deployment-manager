import type { Address } from "@solana/addresses";

import { getKit } from "../../../kit/index.js";

import type { HeadersSchema } from "../../schema/index.schema.js";

const SIGNATURE_EXPIRY_SECONDS = 300;

/**
 * Whether the request's `authorization` header was signed by `wallet`, over
 * exactly `expectedMessage` when one is given. The kit throws for a malformed,
 * expired or mismatched header; every one of those is a refusal, so it answers
 * false rather than failing the request.
 */
export function isSignedBy(headers: HeadersSchema, wallet: Address, expectedMessage?: string): boolean {
  try {
    return getKit().authorization.validateHeaders(headers, wallet, {
      expiry: SIGNATURE_EXPIRY_SECONDS,
      ...(expectedMessage !== undefined && { expected_message: expectedMessage }),
    });
  } catch {
    return false;
  }
}
