import { describe, it, expect } from "vitest";

import { ErrorMessages } from "../../errors/index.js";
import { DeploymentStrategy } from "../../types/index.js";
import { deploymentTimeoutError, rotationTimeError } from "./deploymentTimeoutValidation.js";

const { SIMPLE, SCHEDULED, INFINITE } = DeploymentStrategy;
const SIMPLE_EXTEND = DeploymentStrategy["SIMPLE-EXTEND"];

describe("deploymentTimeoutError", () => {
  it("requires a timeout for SIMPLE and SCHEDULED only", () => {
    expect(deploymentTimeoutError(SIMPLE, null, undefined)).toBe(ErrorMessages.deployments.TIMEOUT_REQUIRED);
    expect(deploymentTimeoutError(SCHEDULED, null, undefined)).toBe(ErrorMessages.deployments.TIMEOUT_REQUIRED);
    expect(deploymentTimeoutError(SIMPLE_EXTEND, null, undefined)).toBeNull();
    expect(deploymentTimeoutError(INFINITE, null, 20)).toBeNull();
  });

  it("puts no lower bound on a non-INFINITE timeout", () => {
    expect(deploymentTimeoutError(SIMPLE, 5, undefined)).toBeNull();
  });

  it("accepts an INFINITE timeout of at least an hour that leaves 10 minutes before rotation", () => {
    expect(deploymentTimeoutError(INFINITE, 60, 49)).toBeNull();
    expect(deploymentTimeoutError(INFINITE, 600, 20)).toBeNull();
  });

  it("rejects an INFINITE timeout under an hour", () => {
    expect(deploymentTimeoutError(INFINITE, 59, 20)).toBe(ErrorMessages.deployments.INVALID_TIMEOUT);
  });

  it("rejects an INFINITE rotation time within 10 minutes of the timeout", () => {
    expect(deploymentTimeoutError(INFINITE, 60, 50)).toBe(ErrorMessages.deployments.INVALID_ROTATION_TIME);
  });
});

describe("rotationTimeError", () => {
  it("accepts a rotation time of at least 5 minutes", () => {
    expect(rotationTimeError(5)).toBeNull();
    expect(rotationTimeError(20)).toBeNull();
  });

  it("rejects a rotation time under 5 minutes, zero and negatives included", () => {
    expect(rotationTimeError(4.5)).toBe(ErrorMessages.deployments.ROTATION_TIME_TOO_SHORT);
    expect(rotationTimeError(0)).toBe(ErrorMessages.deployments.ROTATION_TIME_TOO_SHORT);
    expect(rotationTimeError(-5)).toBe(ErrorMessages.deployments.ROTATION_TIME_TOO_SHORT);
  });
});
