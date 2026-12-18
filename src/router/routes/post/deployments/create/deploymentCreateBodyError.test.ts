import { describe, it, expect, vi } from "vitest";

import { ErrorMessages } from "../../../../../errors/index.js";
import { deploymentCreateBodyError } from "./deploymentCreateBodyError.js";

import type { DeploymentCreateBody } from "../../../../schema/post/index.schema.js";

vi.mock("../../../../../config/index.js", () => ({
  getConfig: () => ({ default_minutes_before_timeout: 20 }),
}));

const JOB_DEFINITION = {
  version: "0.1",
  type: "container",
  ops: [{ type: "container/run", id: "run", args: { image: "ubuntu" } }],
};

const body = (fields: Record<string, unknown>) =>
  ({ name: "dep", replicas: 1, job_definition: JOB_DEFINITION, ...fields }) as unknown as DeploymentCreateBody;

describe("deploymentCreateBodyError", () => {
  it("requires a timeout for SIMPLE and SCHEDULED, given as null or left out", () => {
    expect(deploymentCreateBodyError(body({ strategy: "SIMPLE" }))).toBe(ErrorMessages.deployments.TIMEOUT_REQUIRED);
    expect(deploymentCreateBodyError(body({ strategy: "SIMPLE", timeout: null }))).toBe(
      ErrorMessages.deployments.TIMEOUT_REQUIRED
    );
    expect(deploymentCreateBodyError(body({ strategy: "SCHEDULED", schedule: "0 * * * *" }))).toBe(
      ErrorMessages.deployments.TIMEOUT_REQUIRED
    );
  });

  it("rejects an INFINITE timeout under an hour with the same message as timeout update", () => {
    expect(deploymentCreateBodyError(body({ strategy: "INFINITE", timeout: 59 }))).toBe(
      ErrorMessages.deployments.INVALID_TIMEOUT
    );
  });

  it("accepts an INFINITE or SIMPLE-EXTEND deployment without a timeout", () => {
    expect(deploymentCreateBodyError(body({ strategy: "INFINITE", timeout: null }))).toBeNull();
    expect(deploymentCreateBodyError(body({ strategy: "SIMPLE-EXTEND" }))).toBeNull();
  });

  it("rejects an INFINITE rotation time under the floor, with or without a timeout", () => {
    expect(deploymentCreateBodyError(body({ strategy: "INFINITE", rotation_time: 0 }))).toBe(
      ErrorMessages.deployments.ROTATION_TIME_TOO_SHORT
    );
    expect(deploymentCreateBodyError(body({ strategy: "INFINITE", timeout: 120, rotation_time: -5 }))).toBe(
      ErrorMessages.deployments.ROTATION_TIME_TOO_SHORT
    );
  });

  it("rejects persistent S3 volumes on non-confidential deployments and accepts them when confidential", () => {
    const s3 = {
      type: "s3",
      bucket: "my-bucket",
      IAM: { REGION: "us-east-1", ACCESS_KEY_ID: "ak", SECRET_ACCESS_KEY: "sk" },
    };

    expect(
      deploymentCreateBodyError(body({ strategy: "SIMPLE", timeout: 60, confidential: false, volumes: { data: s3 } }))
    ).toBe(ErrorMessages.deployments.VOLUMES_REQUIRE_CONFIDENTIAL);

    expect(
      deploymentCreateBodyError(
        body({
          strategy: "SIMPLE",
          timeout: 60,
          job_definition: { ...JOB_DEFINITION, volumes: { data: s3 } },
        })
      )
    ).toBe(ErrorMessages.deployments.VOLUMES_REQUIRE_CONFIDENTIAL);

    expect(
      deploymentCreateBodyError(body({ strategy: "SIMPLE", timeout: 60, confidential: true, volumes: { data: s3 } }))
    ).toBeNull();
  });

  it("rejects creating a deployment with more than 10 hot-mounted S3 volumes", () => {
    const s3 = {
      type: "s3",
      bucket: "my-bucket",
      IAM: { REGION: "us-east-1", ACCESS_KEY_ID: "ak", SECRET_ACCESS_KEY: "sk" },
    };
    const elevenVolumes = Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`vol-${i}`, s3]));

    expect(
      deploymentCreateBodyError(
        body({ strategy: "SIMPLE", timeout: 60, confidential: true, volumes: elevenVolumes })
      )
    ).toBe(ErrorMessages.deployments.VOLUME_LIMIT_REACHED);
  });
});
