import { DeploymentStrategy, type JobDefinition } from "@nosana/kit";

import { ErrorMessages } from "../../../../../errors/index.js";
import { deploymentTimeoutError } from "../../../../validators/deploymentTimeoutValidation.js";
import { hasExposedPorts } from "./deploymentCreate.factory.js";
import { resolveRotationTime } from "./resolveRotationTime.js";

import type { DeploymentCreateBody } from "../../../../schema/post/index.schema.js";

/**
 * Why a create body that passed the schema would still be rejected, or null:
 * the timeout rules it shares with timeout updates, and a startup timeout that
 * no exposed port could ever satisfy.
 */
export function deploymentCreateBodyError(body: DeploymentCreateBody): string | null {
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
