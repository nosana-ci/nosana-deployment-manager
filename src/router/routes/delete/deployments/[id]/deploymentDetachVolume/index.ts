import type { RouteHandler } from "fastify";

import { ErrorMessages } from "../../../../../../errors/index.js";
import { withTransaction } from "../../../../../../repositories/index.js";
import {
  collectReferencedOpVolumeNames,
  detachDeploymentVolume,
  findDeploymentVaultKey,
  loadActiveRevisionDefinition,
  pushUnmountToRunningJobs,
  recordVolumeEvent,
} from "../../../../../../volumes/index.js";

import type {
  DeploymentVolumeDetachResult,
  ErrorSchema,
  HeadersSchema,
} from "../../../../../schema/index.schema.js";

/**
 * Detach a persistent volume from a deployment and flush/unmount it on every
 * currently running job. Refuses detachment while the active revision's
 * `op.args.volumes` still references the volume (preventing silent fallback to
 * ephemeral local storage on future jobs).
 */
export const deploymentDetachVolumeHandler: RouteHandler<{
  Params: { deployment: string; name: string };
  Headers: HeadersSchema;
  Reply: DeploymentVolumeDetachResult | ErrorSchema;
}> = async (req, res) => {
  const { db } = res.locals;
  const deployment = res.locals.deployment!;
  const owner = req.headers["x-user-id"];
  const { name } = req.params;

  try {
    const definition = await loadActiveRevisionDefinition(db, deployment.id, deployment.active_revision);
    if (collectReferencedOpVolumeNames(definition).has(name)) {
      res.status(409).send({ error: ErrorMessages.deployments.VOLUME_IN_USE_BY_REVISION });
      return;
    }

    const vaultKey = await findDeploymentVaultKey(db, deployment.vault, owner);
    if (!vaultKey) {
      res.status(500).send({ error: ErrorMessages.vaults.FAILED_TO_FIND_KEY });
      return;
    }

    const removed = await withTransaction((session) =>
      detachDeploymentVolume(db, deployment.id, name, session)
    );
    if (!removed) {
      res.status(404).send({ error: ErrorMessages.deployments.VOLUME_NOT_FOUND });
      return;
    }

    const now = new Date();
    const jobs = await pushUnmountToRunningJobs({ db, deploymentId: deployment.id, vaultKey, name });
    const unmountedCount = jobs.filter(({ status }) => status === "unmounted").length;
    await recordVolumeEvent(
      db,
      deployment.id,
      "VOLUME_DETACHED",
      `Volume "${name}" detached; unmounted on ${unmountedCount}/${jobs.length} running job(s).`,
      now
    );

    res.status(200).send({ name, updated_at: now.toISOString(), jobs });
  } catch (error) {
    res.log.error("Error detaching deployment volume: %s", String(error));
    res.status(500).send({ error: ErrorMessages.generic.SOMETHING_WENT_WRONG });
  }
};
