import type { RouteHandler } from "fastify";

import { ErrorMessages } from "../../../../../errors/index.js";
import { deploymentTimeoutError } from "../../../../validators/deploymentTimeoutValidation.js";

import type { HeadersSchema } from "../../../../schema/index.schema.js";
import type {
  DeploymentUpdateTimeoutError,
  DeploymentUpdateTimeoutSuccess,
} from "../../../../schema/patch/index.schema.js";

export const deploymentUpdateTimeoutHandler: RouteHandler<{
  Body: { timeout: number | null };
  Params: { deployment: string };
  Headers: HeadersSchema;
  Reply: DeploymentUpdateTimeoutSuccess | DeploymentUpdateTimeoutError;
}> = async (req, res) => {
  const { db } = res.locals;
  const timeout = req.body.timeout;
  const deployment = res.locals.deployment!;
  const userId = req.headers["x-user-id"];

  const validationError = deploymentTimeoutError(deployment.strategy, timeout, deployment.rotation_time);
  if (validationError) {
    res.status(400).send({ error: validationError });
    return;
  }

  try {
    const updated_at = new Date();
    const filter =
      timeout === null
        ? { id: { $eq: deployment.id }, owner: { $eq: userId }, timeout: { $exists: true } }
        : { id: { $eq: deployment.id }, owner: { $eq: userId }, timeout: { $ne: timeout } };
    const update =
      timeout === null
        ? { $unset: { timeout: "" as const }, $set: { updated_at } }
        : { $set: { timeout, updated_at } };

    const { acknowledged } = await db.deployments.updateOne(filter, update);

    if (!acknowledged) {
      res.status(500).send({
        error: ErrorMessages.deployments.FAILED_TIMEOUT_UPDATE,
      });
      return;
    }

    res.status(200).send({
      timeout,
      updated_at: updated_at.toISOString(),
    });
  } catch (error) {
    res.log.error(error);
    res
      .status(500)
      .send({ error: ErrorMessages.generic.SOMETHING_WENT_WRONG });
  }
};
