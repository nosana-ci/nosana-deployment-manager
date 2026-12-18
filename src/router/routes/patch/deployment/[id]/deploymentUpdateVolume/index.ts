import type { RouteHandler } from "fastify";
import type { JobDefinition, S3VolumeDefinition } from "@nosana/kit";

import { ErrorMessages } from "../../../../../../errors/index.js";
import { withTransaction } from "../../../../../../repositories/index.js";
import {
  decryptS3VolumeConfig,
  deploymentVolumeMountsProblem,
  findDeploymentVaultKey,
  listDeploymentVolumeBindings,
  loadActiveRevisionDefinition,
  pushMountOrSwapToRunningJobs,
  recordVolumeEvent,
  toDeploymentVolumeSummary,
  updateDeploymentVolume,
  validateOpsAgainstDefinition,
  validateS3Volume,
  type VolumeCollections,
} from "../../../../../../volumes/index.js";

import type {
  DeploymentVolumeMutationResult,
  ErrorSchema,
  HeadersSchema,
  UpdateDeploymentVolumeBody,
} from "../../../../../schema/index.schema.js";

function validateUpdateBody(
  confidential: boolean,
  name: string,
  volume: S3VolumeDefinition | undefined,
  ops: UpdateDeploymentVolumeBody["ops"]
): string | null {
  if (!confidential) return ErrorMessages.deployments.VOLUMES_REQUIRE_CONFIDENTIAL;
  if (volume === undefined && ops === undefined) {
    return "Provide at least one of `volume` or `ops` to update.";
  }
  return volume !== undefined ? validateS3Volume(name, volume) : null;
}

/** Why the active revision's jobs cannot mount the volume at its new `ops` beside the deployment's others. */
async function updatedOpsMountsProblem(
  db: VolumeCollections,
  deploymentId: string,
  updated: { name: string; ops: NonNullable<UpdateDeploymentVolumeBody["ops"]> },
  definition: JobDefinition | undefined
): Promise<string | null> {
  if (!definition) return null;
  const bindings = await listDeploymentVolumeBindings(db, deploymentId);
  const others = bindings.filter(({ name }) => name !== updated.name);
  return deploymentVolumeMountsProblem(definition, [updated, ...others]);
}

/**
 * Update an attached deployment volume's S3 config/credentials and/or op
 * targets, remounting it (unmount then mount) in every currently running job.
 */
export const deploymentUpdateVolumeHandler: RouteHandler<{
  Body: UpdateDeploymentVolumeBody;
  Params: { deployment: string; name: string };
  Headers: HeadersSchema;
  Reply: DeploymentVolumeMutationResult | ErrorSchema;
}> = async (req, res) => {
  const { db } = res.locals;
  const deployment = res.locals.deployment!;
  const owner = req.headers["x-user-id"];
  const { name } = req.params;
  const { ops } = req.body;
  const volume = req.body.volume as S3VolumeDefinition | undefined;

  const inputError = validateUpdateBody(deployment.confidential, name, volume, ops);
  if (inputError) {
    res.status(400).send({ error: inputError });
    return;
  }

  try {
    const definition = await loadActiveRevisionDefinition(db, deployment.id, deployment.active_revision);
    const opsError =
      validateOpsAgainstDefinition(ops, name, definition) ??
      (ops ? await updatedOpsMountsProblem(db, deployment.id, { name, ops }, definition) : null);
    if (opsError) {
      res.status(400).send({ error: opsError });
      return;
    }

    const vaultKey = await findDeploymentVaultKey(db, deployment.vault, owner);
    if (!vaultKey) {
      res.status(500).send({ error: ErrorMessages.vaults.FAILED_TO_FIND_KEY });
      return;
    }

    const now = new Date();
    const updated = await withTransaction((session) =>
      updateDeploymentVolume(db, { deployment: deployment.id, name, volume, ops, now }, session)
    );
    if (!updated) {
      res.status(404).send({ error: ErrorMessages.deployments.VOLUME_NOT_FOUND });
      return;
    }

    const effectiveVolume = volume ?? decryptS3VolumeConfig(updated.volume.config);
    const jobs = await pushMountOrSwapToRunningJobs({
      db, deploymentId: deployment.id, activeRevision: deployment.active_revision,
      activeDefinition: definition, vaultKey, operation: "swap", name, volume: effectiveVolume, ops: updated.binding.ops,
    });
    const swapped = jobs.filter(({ status }) => status === "mounted" || status === "already_mounted").length;
    await recordVolumeEvent(
      db, deployment.id, "VOLUME_UPDATED",
      `Volume "${name}" updated; remounted on ${swapped}/${jobs.length} running job(s).`, now
    );
    res.status(200).send({
      volume: toDeploymentVolumeSummary(updated.binding, updated.volume),
      updated_at: now.toISOString(),
      jobs,
    });
  } catch (error) {
    res.log.error("Error updating deployment volume: %s", String(error));
    res.status(500).send({ error: ErrorMessages.generic.SOMETHING_WENT_WRONG });
  }
};
