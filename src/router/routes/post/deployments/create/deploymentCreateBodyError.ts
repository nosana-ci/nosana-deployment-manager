import { DeploymentStrategy, type JobDefinition, type S3VolumeDefinition } from "@nosana/kit";

import { getConfig } from "../../../../../config/index.js";
import { ErrorMessages } from "../../../../../errors/index.js";
import {
  deploymentVolumeMountsProblem,
  extractS3Volumes,
  mergeTopLevelVolumes,
} from "../../../../../volumes/index.js";
import { deploymentTimeoutError, rotationTimeError } from "../../../../validators/deploymentTimeoutValidation.js";
import { hasExposedPorts } from "./deploymentCreate.factory.js";
import { resolveRotationTime } from "./resolveRotationTime.js";

import type { DeploymentCreateBody } from "../../../../schema/post/index.schema.js";

function volumeCreateError(body: DeploymentCreateBody): string | null {
  const definition = body.job_definition as JobDefinition;
  const { volumes: inlineVolumes } = extractS3Volumes(definition);
  const combined = mergeTopLevelVolumes(
    inlineVolumes,
    body.volumes as Record<string, S3VolumeDefinition> | undefined
  );
  const names = Object.keys(combined);
  if (names.length === 0) return null;

  const confidential = body.confidential ?? getConfig().confidential_by_default;
  if (!confidential) return ErrorMessages.deployments.VOLUMES_REQUIRE_CONFIDENTIAL;

  return deploymentVolumeMountsProblem(
    definition,
    names.map((name) => ({ name }))
  );
}

/**
 * Why a create body that passed the schema would still be rejected, or null:
 * the timeout rules it shares with timeout updates, a rotation time too short
 * to rotate in, a startup timeout that no exposed port could ever satisfy,
 * and the persistent S3 volume rules: confidentiality, the per-job cap and
 * targets that overlap.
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
  return volumeCreateError(body);
}
