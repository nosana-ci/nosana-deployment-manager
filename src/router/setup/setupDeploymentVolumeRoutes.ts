import type { FastifyInstance } from "fastify";

import { API_PREFIX } from "../../definitions/api.js";
import {
  getDeploymentMiddleware,
  validateActiveDeploymentMiddleware,
} from "../middleware/index.js";
import { routes } from "../routes/index.js";
import { routeSchemas } from "../schema/index.schema.js";

/** Registers the deployment-level persistent volume endpoints (`GET`/`POST`/`PATCH`/`DELETE`). */
export function setupDeploymentVolumeRoutes(server: FastifyInstance): void {
  const {
    get: { getDeploymentVolumesHandler },
    post: { deploymentAttachVolumeHandler },
    patch: { deploymentUpdateVolumeHandler },
    delete: { deploymentDetachVolumeHandler },
  } = routes;

  const {
    get: { GetDeploymentVolumesSchema },
    post: { DeploymentAttachVolumeSchema },
    patch: { DeploymentUpdateVolumeSchema },
    delete: { DeploymentDetachVolumeSchema },
  } = routeSchemas;

  server.get(
    `${API_PREFIX}/:deployment/volumes`,
    {
      schema: GetDeploymentVolumesSchema,
      preHandler: [getDeploymentMiddleware],
    },
    getDeploymentVolumesHandler
  );

  server.post(
    `${API_PREFIX}/:deployment/volumes`,
    {
      schema: DeploymentAttachVolumeSchema,
      preHandler: [getDeploymentMiddleware, validateActiveDeploymentMiddleware],
    },
    deploymentAttachVolumeHandler
  );

  server.patch(
    `${API_PREFIX}/:deployment/volumes/:name`,
    {
      schema: DeploymentUpdateVolumeSchema,
      preHandler: [getDeploymentMiddleware, validateActiveDeploymentMiddleware],
    },
    deploymentUpdateVolumeHandler
  );

  // Allow detaching volumes even on ARCHIVED deployments so stored S3 credentials can always be purged.
  server.delete(
    `${API_PREFIX}/:deployment/volumes/:name`,
    {
      schema: DeploymentDetachVolumeSchema,
      preHandler: [getDeploymentMiddleware],
    },
    deploymentDetachVolumeHandler
  );
}
