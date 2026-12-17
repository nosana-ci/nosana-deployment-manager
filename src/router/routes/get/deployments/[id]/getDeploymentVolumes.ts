import type { RouteHandler } from "fastify";

import { ErrorMessages } from "../../../../../errors/index.js";
import { listDeploymentVolumes, toDeploymentVolumeSummary } from "../../../../../volumes/index.js";

import type { HeadersSchema } from "../../../../schema/index.schema.js";
import type {
  GetDeploymentVolumesError,
  GetDeploymentVolumesSuccess,
} from "../../../../schema/get/deployments/[id]/getDeploymentVolumes.schema.js";

export const getDeploymentVolumesHandler: RouteHandler<{
  Params: { deployment: string };
  Headers: HeadersSchema;
  Reply: GetDeploymentVolumesSuccess | GetDeploymentVolumesError;
}> = async (_req, res) => {
  const { db } = res.locals;
  const deployment = res.locals.deployment!;

  try {
    const hydrated = await listDeploymentVolumes(db, deployment.id);
    res.status(200).send({
      volumes: hydrated.map(({ binding, volume }) => toDeploymentVolumeSummary(binding, volume)),
    });
  } catch (error) {
    res.log.error("Error listing deployment volumes: %s", String(error));
    res.status(500).send({ error: ErrorMessages.generic.SOMETHING_WENT_WRONG });
  }
};
