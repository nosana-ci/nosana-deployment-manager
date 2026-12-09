import { DeploymentStrategy, type JobDefinition } from "@nosana/kit";

import { ErrorMessages } from "../../../../../errors/index.js";
import { deploymentTimeoutError, rotationTimeError } from "../../../../validators/deploymentTimeoutValidation.js";
import { hasExposedPorts } from "./deploymentCreate.factory.js";
import { resolveRotationTime } from "./resolveRotationTime.js";

import type { DeploymentCreateBody } from "../../../../schema/post/index.schema.js";

/**
 * Why a create body that passed the schema would still be rejected, or null:
 * the timeout rules it shares with timeout updates, a rotation time too short
 * to rotate in, and a startup timeout that no exposed port could ever satisfy.
 */
export function deploymentCreateBodyError(body: DeploymentCreateBody): string | null {
  const rotationError =
    body.strategy === DeploymentStrategy.INFINITE && body.rotation_time !== undefined
      ? rotationTimeError(body.rotation_time)
      : null;
  if (rotationError) return rotationError;
  const timeoutError = deploymentTimeoutError(
    body.strategy,
    body.timeout ?? null,
    body.strategy === DeploymentStrategy.INFINITE ? resolveRotationTime(body.rotation_time) : undefined
  );
  if (timeoutError) return timeoutError;
  if (
    body.strategy === DeploymentStrategy.INFINITE &&
    body.startup_timeout &&
    !hasExposedPorts(body.job_definition as JobDefinition)
  ) {
    return ErrorMessages.deployments.STARTUP_TIMEOUT_WITHOUT_ENDPOINTS;
  }
  return null;
}
