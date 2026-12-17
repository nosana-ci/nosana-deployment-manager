import type { S3VolumeDefinition } from "@nosana/kit";

import { decryptWithKey } from "../vault/decrypt.js";
import { encryptWithKey } from "../vault/encrypt.js";

import type {
  DeploymentVolumeDocument,
  StoredS3VolumeConfig,
  VolumeDocument,
  VolumeOpTarget,
} from "../types/index.js";

/** Redacted public view of a volume attached to a deployment (never contains IAM secrets). */
export type DeploymentVolumeSummary = {
  id: string;
  name: string;
  provider: VolumeDocument["provider"];
  type: VolumeDocument["type"];
  bucket?: string;
  url?: string;
  region: string;
  ops?: VolumeOpTarget[];
  created_at: string;
  updated_at: string;
};

/** Encrypts an S3 volume's credentials for storage in `volumes.config`. */
export function encryptS3VolumeConfig(volume: S3VolumeDefinition): StoredS3VolumeConfig {
  const bucket = "bucket" in volume ? volume.bucket : undefined;
  const url = volume.url;
  return {
    ...(bucket !== undefined && { bucket }),
    ...(url !== undefined && { url }),
    iam: {
      region: volume.IAM.REGION,
      access_key_id: encryptWithKey(volume.IAM.ACCESS_KEY_ID),
      secret_access_key: encryptWithKey(volume.IAM.SECRET_ACCESS_KEY),
    },
  };
}

/** Decrypts a stored `volumes.config` back into a `JobDefinition` / node `S3VolumeDefinition`. */
export function decryptS3VolumeConfig(config: StoredS3VolumeConfig): S3VolumeDefinition {
  const IAM = {
    REGION: config.iam.region,
    ACCESS_KEY_ID: decryptWithKey(config.iam.access_key_id),
    SECRET_ACCESS_KEY: decryptWithKey(config.iam.secret_access_key),
  };

  if (config.bucket !== undefined) {
    return {
      type: "s3",
      bucket: config.bucket,
      ...(config.url !== undefined && { url: config.url }),
      IAM,
    };
  }

  return {
    type: "s3",
    url: config.url ?? "",
    IAM,
  };
}

/** Projects a stored deployment volume binding + volume doc into a safe API response view. */
export function toDeploymentVolumeSummary(
  binding: DeploymentVolumeDocument,
  volume: VolumeDocument
): DeploymentVolumeSummary {
  return {
    id: volume.id,
    name: binding.name,
    provider: volume.provider,
    type: volume.type,
    ...(volume.config.bucket !== undefined && { bucket: volume.config.bucket }),
    ...(volume.config.url !== undefined && { url: volume.config.url }),
    region: volume.config.iam.region,
    ...(binding.ops !== undefined && { ops: binding.ops }),
    created_at: binding.created_at.toISOString(),
    updated_at: binding.updated_at.toISOString(),
  };
}

/** Returns a shallowly-cloned request body with S3 IAM credentials masked for debug logs. */
export function redactVolumeSecretsForLog(body: unknown): unknown {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return body;
  const record = body as Record<string, unknown>;
  const redacted: Record<string, unknown> = { ...record };

  if (redacted.volumes !== undefined) {
    redacted.volumes = redactVolumeMap(redacted.volumes);
  }
  if (typeof redacted.job_definition === "object" && redacted.job_definition !== null) {
    const jd = redacted.job_definition as Record<string, unknown>;
    if (jd.volumes !== undefined) {
      redacted.job_definition = { ...jd, volumes: redactVolumeMap(jd.volumes) };
    }
  }
  return redacted;
}

function redactVolumeMap(value: unknown): unknown {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return value;
  const result: Record<string, unknown> = {};
  for (const [name, entry] of Object.entries(value as Record<string, unknown>)) {
    if (typeof entry === "object" && entry !== null && "IAM" in entry) {
      const rest = { ...(entry as Record<string, unknown>) };
      delete rest.IAM;
      result[name] = { ...rest, IAM: "[REDACTED]" };
    } else {
      result[name] = entry;
    }
  }
  return result;
}
