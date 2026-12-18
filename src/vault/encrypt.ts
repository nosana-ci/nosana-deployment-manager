import crypto from "crypto";

import { getConfig } from "../config/index.js";
import { algorithm, deriveVaultKey, separator } from "./index.js";

export function encryptWithKey(value: string): string {
  const password = getConfig().vault_key;
  if (!password) return value;

  const iv = crypto.randomBytes(16);
  const key = deriveVaultKey(password);
  const cipher = crypto.createCipheriv(algorithm, key, iv);

  let encrypted = cipher.update(value, 'utf8', 'hex');
  encrypted += cipher.final('hex');

  const authTag = cipher.getAuthTag();

  return iv.toString('hex') + separator + authTag.toString('hex') + separator + encrypted;
}