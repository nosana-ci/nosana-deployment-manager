import { ErrorMessages } from "../../errors/index.js";
import { DeploymentStrategy } from "../../types/index.js";

/** The shortest timeout an INFINITE deployment may set. */
const MIN_INFINITE_TIMEOUT_MINUTES = 60;

/**
 * The shortest rotation time an INFINITE deployment may be created with: the
 * replacement must be listed, picked up and started before the job ends.
 */
const MIN_ROTATION_TIME_MINUTES = 5;

/** How long an INFINITE job runs, at least, before its rotation starts. */
const MIN_RUN_BEFORE_ROTATION_MINUTES = 10;

/** Strategies whose jobs end at their timeout, so they cannot run without one. */
const TIMEOUT_REQUIRED_STRATEGIES: readonly DeploymentStrategy[] = [
  DeploymentStrategy.SIMPLE,
  DeploymentStrategy.SCHEDULED,
];

/**
 * Why a deployment's timeout would be rejected for its strategy, or null when
 * it is valid. Shared by create and timeout update, so a deployment can never
 * be updated into a state it could not be created in. `timeout` is null when
 * unset; `rotationTimeMinutes` is the value the deployment stores, its default
 * included.
 */
export function deploymentTimeoutError(
  strategy: DeploymentStrategy,
  timeout: number | null,
  rotationTimeMinutes: number | undefined
): string | null {
  if (timeout === null) {
    return TIMEOUT_REQUIRED_STRATEGIES.includes(strategy) ? ErrorMessages.deployments.TIMEOUT_REQUIRED : null;
  }
  if (strategy !== DeploymentStrategy.INFINITE) return null;

  if (timeout < MIN_INFINITE_TIMEOUT_MINUTES) return ErrorMessages.deployments.INVALID_TIMEOUT;
  if (rotationTimeMinutes !== undefined && rotationTimeMinutes >= timeout - MIN_RUN_BEFORE_ROTATION_MINUTES) {
    return ErrorMessages.deployments.INVALID_ROTATION_TIME;
  }
  return null;
}

/**
 * Why a rotation time given on create would be rejected, or null. Only the
 * input is held to the floor: `deploymentTimeoutError` also judges stored
 * values, which a deployment could not change if they fell below it.
 */
export function rotationTimeError(rotationTimeMinutes: number): string | null {
  return rotationTimeMinutes < MIN_ROTATION_TIME_MINUTES ? ErrorMessages.deployments.ROTATION_TIME_TOO_SHORT : null;
}
