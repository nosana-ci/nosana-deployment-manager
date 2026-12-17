export * from "./decrypt.js";
export * from "./encrypt.js";
export * from "./deriveKey.js";

export const salt = 'vault-encryption';
export const algorithm = 'aes-256-gcm';
export const separator = ':';
