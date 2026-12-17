import type { RouteHandler } from "fastify";
import type { JobDefinition, S3VolumeDefinition } from "@nosana/kit";

import { ErrorMessages } from "../../../../../../errors/index.js";
import { withTransaction } from "../../../../../../repositories/index.js";
import {
  attachDeploymentVolume,
  findDeploymentVaultKey,
  listDeploymentVolumes,
  loadActiveRevisionDefinition,
  MAX_HOT_VOLUMES_PER_DEPLOYMENT,
  pushMountOrSwapToRunningJobs,
  recordVolumeEvent,
  resolveHotMountOps,
  toDeploymentVolumeSummary,
  validateOpsAgainstDefinition,
  validateS3Volume,
  VolumeAlreadyExistsError,
  type VolumeCollections,
} from "../../../../../../volumes/index.js";

import type {
  AttachDeploymentVolumeBody,
  DeploymentVolumeMutationResult,
  ErrorSchema,
  HeadersSchema,
} from "../../../../../schema/index.schema.js";

function validateAttachInput(
  confidential: boolean,
  name: string,
  volume: S3VolumeDefinition
): string | null {
  if (!confidential) return ErrorMessages.deployments.VOLUMES_REQUIRE_CONFIDENTIAL;
  return validateS3Volume(name, volume);
}

async function exceedsHotVolumeLimit(
  db: VolumeCollections,
  deploymentId: string,
  incoming: { name: string; ops?: AttachDeploymentVolumeBody["ops"] },
  definition: JobDefinition | undefined
): Promise<boolean> {
  if (resolveHotMountOps(incoming.name, incoming.ops, definition).length === 0) return false;
  const existing = await listDeploymentVolumes(db, deploymentId);
  const currentHotCount = existing.filter(
    ({ binding }) => resolveHotMountOps(binding.name, binding.ops, definition).length > 0
  ).length;
  return currentHotCount >= MAX_HOT_VOLUMES_PER_DEPLOYMENT;
}

/**
 * Attach a persistent S3 volume to a confidential deployment and hot-mount it
 * on every currently running job under `/mnt/nosana/volumes`. Stored in its own
 * collections (never on a revision), and automatically synced onto future jobs.
 */
export const deploymentAttachVolumeHandler: RouteHandler<{
  Body: AttachDeploymentVolumeBody;
  Params: { deployment: string };
  Headers: HeadersSchema;
  Reply: DeploymentVolumeMutationResult | ErrorSchema;
}> = async (req, res) => {
  const { db } = res.locals;
  const deployment = res.locals.deployment!;
  const owner = req.headers["x-user-id"];
  const { name, ops } = req.body;
  const volume = req.body.volume as S3VolumeDefinition;

  const inputError = validateAttachInput(deployment.confidential, name, volume);
  if (inputError) {
    res.status(400).send({ error: inputError });
    return;
  }

  try {
    const definition = await loadActiveRevisionDefinition(db, deployment.id, deployment.active_revision);
    const opsError = validateOpsAgainstDefinition(ops, name, definition);
    if (opsError) {
      res.status(400).send({ error: opsError });
      return;
    }

    if (await exceedsHotVolumeLimit(db, deployment.id, { name, ops }, definition)) {
      res.status(400).send({ error: ErrorMessages.deployments.VOLUME_LIMIT_REACHED });
      return;
    }

    const vaultKey = await findDeploymentVaultKey(db, deployment.vault, owner);
    if (!vaultKey) {
      res.status(500).send({ error: ErrorMessages.vaults.FAILED_TO_FIND_KEY });
      return;
    }

    const now = new Date();
    const attached = await withTransaction((session) =>
      attachDeploymentVolume(db, { deployment: deployment.id, owner, name, volume, ops, now }, session)
    );
    const jobs = await pushMountOrSwapToRunningJobs({
      db, deploymentId: deployment.id, activeRevision: deployment.active_revision,
      activeDefinition: definition, vaultKey, operation: "mount", name, volume, ops,
    });
    const mounted = jobs.filter(({ status }) => status === "mounted" || status === "already_mounted").length;
    await recordVolumeEvent(
      db, deployment.id, "VOLUME_ATTACHED",
      `Volume "${name}" attached; mounted on ${mounted}/${jobs.length} running job(s).`, now
    );
    res.status(200).send({
      volume: toDeploymentVolumeSummary(attached.binding, attached.volume),
      updated_at: now.toISOString(),
      jobs,
    });
  } catch (error) {
    if (error instanceof VolumeAlreadyExistsError) {
      res.status(409).send({ error: ErrorMessages.deployments.VOLUME_ALREADY_EXISTS });
      return;
    }
    res.log.error("Error attaching deployment volume: %s", String(error));
    res.status(500).send({ error: ErrorMessages.generic.SOMETHING_WENT_WRONG });
  }
};
