import { describe, it, expect } from "vitest";
import type { JobDefinition } from "@nosana/kit";

import {
  isStagingPathConflict,
  isValidVolumeName,
  validateJobDefinitionVolumes,
  validateS3Volume,
  validateVolumeOpTargets,
} from "./validate.js";
import { collectEligibleOpIds, resolveHotMountOps } from "./resolveOps.js";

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

  it("accepts relative and absolute op targets the node accepts", () => {
    for (const target of ["datasets", "team/datasets", "/home/data", "/opt/models/v2"]) {
      expect(validateVolumeOpTargets([{ id: "trainer", target }], "datasets")).toBeNull();
    }
  });

  it("refuses op targets the node refuses, saying why", () => {
    const refusal = (target: string) => validateVolumeOpTargets([{ id: "trainer", target }], "datasets");
    expect(refusal("/proc/sys")).toBe(
      'Invalid target "/proc/sys" for operation "trainer": A volume cannot be mounted on, over or under /proc.'
    );
    expect(refusal("/mnt")).toContain("/mnt/nosana/volumes");
    expect(refusal("/dev/shm")).toContain("/dev");
    expect(refusal("/sys")).toContain("/sys");
    expect(refusal("/")).toContain("container's root");
    expect(refusal("/home/../etc")).toContain("plain path");
    expect(refusal("datasets/")).toContain("relative target");
    expect(refusal("../escape")).toContain("relative target");
  });

  it("detects /mnt/nosana/volumes conflicts in op volume destinations", () => {
    expect(isStagingPathConflict("/mnt/nosana/volumes")).toBe(true);
    expect(isStagingPathConflict("/mnt/nosana/volumes/custom")).toBe(true);
    expect(isStagingPathConflict("/mnt/nosana/volumes-other")).toBe(false);
    expect(isStagingPathConflict("/data")).toBe(false);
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

  it("validates op targets and resolves default eligible container/run ops", () => {
    const def = {
      version: "0.1",
      ops: [
        { type: "container/run", id: "trainer", args: { image: "img" } },
        { type: "container/run", id: "evaluator", args: { image: "img" } },
        {
          type: "container/run",
          id: "staging-conflict",
          args: { image: "img", volumes: [{ name: "x", dest: "/mnt/nosana/volumes/x" }] },
        },
        { type: "container/create-volume", id: "legacy", args: { name: "v" } },
      ],
    } as unknown as JobDefinition;

    const ctx = collectEligibleOpIds(def);
    expect([...ctx.validOpIds]).toEqual(["trainer", "evaluator"]);
    expect([...ctx.stagingSkippedOpIds]).toEqual(["staging-conflict"]);

    expect(validateVolumeOpTargets([{ id: "trainer" }], "datasets", ctx)).toBeNull();
    expect(validateVolumeOpTargets([{ id: "staging-conflict" }], "datasets", ctx)).toContain(
      "explicitly mounts"
    );
    expect(validateVolumeOpTargets([{ id: "unknown" }], "datasets", ctx)).toContain("Unknown");
    expect(
      validateVolumeOpTargets([{ id: "trainer" }, { id: "trainer" }], "datasets", ctx)
    ).toContain("Duplicate");

    expect(resolveHotMountOps("datasets", undefined, def)).toEqual([
      { id: "trainer", target: "datasets", readonly: false },
      { id: "evaluator", target: "datasets", readonly: false },
    ]);
    expect(
      resolveHotMountOps("datasets", [{ id: "trainer", target: "custom/dir", readonly: true }], def)
    ).toEqual([{ id: "trainer", target: "custom/dir", readonly: true }]);
  });

  it("skips hot-mounting a volume for the entire job when any op already mounts it via op.args.volumes", () => {
    const def = {
      version: "0.1",
      ops: [
        {
          type: "container/run",
          id: "op-a",
          args: { image: "img", volumes: [{ name: "shared-s3", dest: "/data" }] },
        },
        { type: "container/run", id: "op-b", args: { image: "img" } },
      ],
    } as unknown as JobDefinition;

    expect(resolveHotMountOps("shared-s3", undefined, def)).toEqual([]);
    expect(resolveHotMountOps("other-s3", undefined, def)).toEqual([
      { id: "op-a", target: "other-s3", readonly: false },
      { id: "op-b", target: "other-s3", readonly: false },
    ]);
  });
});
