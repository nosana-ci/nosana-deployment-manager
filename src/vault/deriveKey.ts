import crypto from "crypto";

import { salt } from "./index.js";

const KEY_LENGTH_BYTES = 32;
const derivedKeys = new Map<string, Buffer>();

/**
 * Derives and caches the 32-byte AES key for `password` so repeated encrypt /
 * decrypt calls (e.g. multiple volume secrets) do not stall the event loop with
 * `scryptSync` on every field.
 */
export function deriveVaultKey(password: string): Buffer {
  const cached = derivedKeys.get(password);
  if (cached) return cached;

  const derived = crypto.scryptSync(password, salt, KEY_LENGTH_BYTES);
  derivedKeys.set(password, derived);
  return derived;
}
