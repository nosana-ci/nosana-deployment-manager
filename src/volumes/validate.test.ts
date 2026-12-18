import { describe, it, expect } from "vitest";
import type { JobDefinition } from "@nosana/kit";

import {
  isValidVolumeName,
  validateJobDefinitionVolumes,
  validateS3Volume,
  validateVolumeOpTargets,
} from "./validate.js";

const VALID_IAM = {
  REGION: "auto",
  ACCESS_KEY_ID: "key-id",
  SECRET_ACCESS_KEY: "secret-key",
};

describe("volume validation", () => {
  it("enforces 1-63 char volume names matching the node pattern", () => {
    expect(isValidVolumeName("datasets")).toBe(true);
    expect(isValidVolumeName("a".repeat(63))).toBe(true);
    expect(isValidVolumeName("a".repeat(64))).toBe(false);
    expect(isValidVolumeName("-leading-dash")).toBe(false);
    expect(isValidVolumeName("a/b")).toBe(false);
    expect(isValidVolumeName("")).toBe(false);
  });

  it("accepts absolute op targets the node accepts", () => {
    for (const target of ["/mnt/nosana/volumes/datasets", "/home/data", "/opt/models/v2", "/mnt"]) {
      expect(validateVolumeOpTargets([{ id: "trainer", target }], "/mnt/nosana/volumes/datasets")).toBeNull();
    }
  });

  it("refuses op targets the node refuses, saying why", () => {
    const refusal = (target: string) =>
      validateVolumeOpTargets([{ id: "trainer", target }], "/mnt/nosana/volumes/datasets");
    expect(refusal("/proc/sys")).toBe(
      'Invalid target "/proc/sys" for operation "trainer": A volume cannot be mounted on, over or under /proc.'
    );
    expect(refusal("/dev/shm")).toContain("/dev");
    expect(refusal("/sys")).toContain("/sys");
    expect(refusal("/")).toContain("container's root");
    expect(refusal("/home/../etc")).toContain("plain path");
    expect(refusal("datasets")).toContain("absolute path");
  });

  it("accepts valid bucket+url, bucket-only, and s3:// URI volumes", () => {
    expect(
      validateS3Volume("datasets", {
        type: "s3",
        bucket: "my-bucket/prefix",
        url: "https://r2.example.com",
        IAM: VALID_IAM,
      })
    ).toBeNull();

    expect(
      validateS3Volume("aws_bucket", {
        type: "s3",
        bucket: "my-bucket",
        IAM: VALID_IAM,
      })
    ).toBeNull();

    expect(
      validateS3Volume("uri_vol", {
        type: "s3",
        url: "s3://my-bucket/data",
        IAM: VALID_IAM,
      })
    ).toBeNull();
  });

  it("rejects SSRF-unsafe private/loopback/metadata/internal S3 endpoint URLs", () => {
    for (const url of [
      "http://localhost:9000",
      "http://127.0.0.1:9000",
      "http://169.254.169.254/latest",
      "http://10.0.0.5:9000",
      "http://192.168.1.10:9000",
      "http://[::1]:9000",
      "http://minio:9000",
      "https://user:pass@r2.example.com",
      "https://r2.example.com?foo=bar",
    ]) {
      expect(
        validateS3Volume("bad", { type: "s3", bucket: "b", url, IAM: VALID_IAM }),
        `expected ${url} to fail`
      ).not.toBeNull();
    }
  });

  it("rejects path traversal in bucket/URI and placeholder/control chars in IAM", () => {
    expect(
      validateS3Volume("trav", { type: "s3", bucket: "my-bucket/../other", IAM: VALID_IAM })
    ).not.toBeNull();
    expect(
      validateS3Volume("bad_uri", { type: "s3", url: "https://not-s3", IAM: VALID_IAM })
    ).not.toBeNull();
    expect(
      validateS3Volume("bad_iam", {
        type: "s3",
        bucket: "b",
        IAM: { ...VALID_IAM, SECRET_ACCESS_KEY: "%%ops.a%%" },
      })
    ).not.toBeNull();
  });

  it("validates S3 entries in JobDefinition.volumes and ignores local entries", () => {
    const def = {
      version: "0.1",
      ops: [],
      volumes: {
        scratch: { type: "local" },
        ["a".repeat(64)]: { type: "s3", bucket: "b", IAM: VALID_IAM },
      },
    } as unknown as JobDefinition;

    expect(validateJobDefinitionVolumes(def)).toContain("1-63");
  });

  it("checks op entries against the active revision's container/run operations", () => {
    const containerOpIds = new Set(["trainer", "evaluator"]);
    const check = (ops: Parameters<typeof validateVolumeOpTargets>[0]) =>
      validateVolumeOpTargets(ops, "/mnt/nosana/volumes/datasets", containerOpIds);

    expect(check([{ id: "trainer" }])).toBeNull();
    expect(check([{ id: "unknown" }])).toContain("Unknown");
    expect(check([{ id: "trainer" }, { id: "trainer" }])).toContain("Duplicate");
    expect(check([])).toContain("at least one");
  });
});
