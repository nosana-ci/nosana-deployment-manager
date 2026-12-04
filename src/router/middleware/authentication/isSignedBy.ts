import type { Address } from "@solana/addresses";

import { getKit } from "../../../kit/index.js";

import type { HeadersSchema } from "../../schema/index.schema.js";

const SIGNATURE_EXPIRY_SECONDS = 300;

/**
 * Whether the request's `authorization` header is `wallet`'s signature over
 * exactly `message`. The message binds a signature to its purpose, so one made
 * for another purpose is refused. The kit throws for a malformed, expired or
 * mismatched header; every one of those is a refusal, so it answers false
 * rather than failing the request.
 */
export function isSignedBy(headers: HeadersSchema, wallet: Address, message: string): boolean {
  try {
    return getKit().authorization.validateHeaders(headers, wallet, {
      expected_message: message,
      expiry: SIGNATURE_EXPIRY_SECONDS,
    });
  } catch {
    return false;
  }
}
