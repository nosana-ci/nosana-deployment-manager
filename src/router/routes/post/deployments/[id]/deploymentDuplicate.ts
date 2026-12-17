import type { RouteHandler } from "fastify";

import { ErrorMessages } from "../../../../../errors/index.js";
import { withTransaction } from "../../../../../repositories/index.js";
import { DeploymentStatus } from "../../../../../types/index.js";
import { duplicateDeploymentVolumes } from "../../../../../volumes/index.js";

import type { HeadersSchema } from "../../../../schema/index.schema.js";
import type {
  DeploymentDuplicateBody,
  DeploymentDuplicateError,
  DeploymentDuplicateSuccess,
} from "../../../../schema/post/index.schema.js";

import { duplicateDeployment, startDeploymentUpdate } from "../create/deploymentCreate.factory.js";

class DuplicateAbortError extends Error {}

export const deploymentDuplicateHandler: RouteHandler<{
  Body: DeploymentDuplicateBody;
  Params: { deployment: string };
  Headers: HeadersSchema;
  Reply: DeploymentDuplicateSuccess | DeploymentDuplicateError;
}> = async (req, res) => {
  const { db } = res.locals;
  const source = res.locals.deployment!;
  const userId = req.headers["x-user-id"];

  try {
    const active = await db.revisions.findOne({
      deployment: source.id,
      revision: source.active_revision,
    });

    if (!active) {
      res.status(500).send({ error: ErrorMessages.deployments.FAILED_TO_DUPLICATE });
      return;
    }

    const created_at = new Date();
    const { deployment, revision } = await duplicateDeployment(
      source,
      active.job_definition,
      {
        name: req.body.name ?? `${source.name} (copy)`,
        market: req.body.market,
        knownS3VolumeNames: active.s3_volume_names,
      },
      userId,
      created_at
    );

    // Insert revision, deployment, copied volumes, and optional autostart atomically.
    await withTransaction(async (session) => {
      const { acknowledged: revAck } = await db.revisions.insertOne(revision, { session });
      if (!revAck) throw new DuplicateAbortError(ErrorMessages.deployments.FAILED_TO_CREATE_NEW_REVISION);

      const { acknowledged } = await db.deployments.insertOne(deployment, { session });
      if (!acknowledged) throw new DuplicateAbortError(ErrorMessages.deployments.FAILED_TO_DUPLICATE);

      await duplicateDeploymentVolumes(
        db,
        { sourceDeployment: source.id, targetDeployment: deployment.id, owner: userId, created_at },
        session
      );

      // Auto-start: move DRAFT -> STARTING via an update so the change-stream
      // listener schedules the first LIST task (listeners only react to updates).
      if (req.body.autostart) {
        await db.deployments.updateOne(
          { id: deployment.id, owner: userId },
          startDeploymentUpdate(created_at),
          { session }
        );
      }
    });

    const status = req.body.autostart ? DeploymentStatus.STARTING : DeploymentStatus.DRAFT;
    res.status(200);
    return {
      ...deployment,
      status,
      active_jobs: 0,
      created_at: created_at.toISOString(),
      updated_at: created_at.toISOString(),
    };
  } catch (error) {
    if (error instanceof DuplicateAbortError) {
      res.status(500).send({ error: error.message });
      return;
    }
    res.log.error(error);
    res.status(500).send({ error: ErrorMessages.generic.SOMETHING_WENT_WRONG });
  }
};
