import { describe, it, expect, vi, beforeEach } from "vitest";
import type { S3VolumeDefinition } from "@nosana/kit";

const configState = vi.hoisted(() => ({ vault_key: "test-encryption-secret" as string | undefined }));
vi.mock("../config/index.js", () => ({
  getConfig: () => ({ vault_key: configState.vault_key }),
}));

import {
  decryptS3VolumeConfig,
  encryptS3VolumeConfig,
  redactVolumeSecretsForLog,
  toDeploymentVolumeSummary,
} from "./crypto.js";
import { VolumeProvider, VolumeType } from "../types/index.js";

const SAMPLE_BUCKET_VOLUME: S3VolumeDefinition = {
  type: "s3",
  bucket: "my-bucket/checkpoints",
  url: "https://r2.example.com",
  IAM: {
    REGION: "auto",
    ACCESS_KEY_ID: "AKIA_TEST_KEY",
    SECRET_ACCESS_KEY: "SUPER_SECRET_KEY",
  },
};

const SAMPLE_URI_VOLUME: S3VolumeDefinition = {
  type: "s3",
  url: "s3://aws-bucket/data",
  IAM: {
    REGION: "us-east-1",
    ACCESS_KEY_ID: "AKIA_AWS",
    SECRET_ACCESS_KEY: "SECRET_AWS",
  },
};

describe("volume crypto and redaction", () => {
  beforeEach(() => {
    configState.vault_key = "test-encryption-secret";
  });

  it("encrypts IAM credentials at rest and decrypts them back identically", () => {
    const encrypted = encryptS3VolumeConfig(SAMPLE_BUCKET_VOLUME);

    expect(encrypted.bucket).toBe("my-bucket/checkpoints");
    expect(encrypted.url).toBe("https://r2.example.com");
    expect(encrypted.iam.region).toBe("auto");
    expect(encrypted.iam.access_key_id).not.toContain("AKIA_TEST_KEY");
    expect(encrypted.iam.secret_access_key).not.toContain("SUPER_SECRET_KEY");

    expect(decryptS3VolumeConfig(encrypted)).toEqual(SAMPLE_BUCKET_VOLUME);

    const uriEncrypted = encryptS3VolumeConfig(SAMPLE_URI_VOLUME);
    expect(uriEncrypted.bucket).toBeUndefined();
    expect(decryptS3VolumeConfig(uriEncrypted)).toEqual(SAMPLE_URI_VOLUME);
  });

  it("projects a redacted public summary without any IAM credentials", () => {
    const now = new Date("2026-12-17T00:00:00.000Z");
    const encrypted = encryptS3VolumeConfig(SAMPLE_BUCKET_VOLUME);
    const summary = toDeploymentVolumeSummary(
      {
        deployment: "dep-1",
        owner: "owner-1",
        name: "checkpoints",
        volume_id: "vol-1",
        ops: [{ id: "trainer", target: "checkpoints", readonly: false }],
        created_at: now,
        updated_at: now,
      },
      {
        id: "vol-1",
        owner: "owner-1",
        provider: VolumeProvider.BYO,
        type: VolumeType.S3,
        config: encrypted,
        created_at: now,
        updated_at: now,
      }
    );

    expect(summary).toEqual({
      id: "vol-1",
      name: "checkpoints",
      provider: "byo",
      type: "s3",
      bucket: "my-bucket/checkpoints",
      url: "https://r2.example.com",
      region: "auto",
      ops: [{ id: "trainer", target: "checkpoints", readonly: false }],
      created_at: "2026-12-17T00:00:00.000Z",
      updated_at: "2026-12-17T00:00:00.000Z",
    });
    expect(JSON.stringify(summary)).not.toContain("AKIA_TEST_KEY");
    expect(JSON.stringify(summary)).not.toContain("SUPER_SECRET_KEY");
  });

  it("redacts IAM blocks from top-level and inline job_definition volumes before logging", () => {
    const redacted = redactVolumeSecretsForLog({
      name: "dep",
      volumes: { top: SAMPLE_BUCKET_VOLUME },
      job_definition: { version: "0.1", ops: [], volumes: { inline: SAMPLE_URI_VOLUME } },
    });

    const text = JSON.stringify(redacted);
    expect(text).not.toContain("SUPER_SECRET_KEY");
    expect(text).not.toContain("SECRET_AWS");
    expect(text).toContain("[REDACTED]");
  });
});
