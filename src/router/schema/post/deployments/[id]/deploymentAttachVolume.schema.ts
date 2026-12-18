import { FastifySchema } from "fastify";

import {
  AttachDeploymentVolumeBodySchema,
  DeploymentVolumeMutationResultSchema,
} from "../../../components/volume.schema.js";

export const DeploymentAttachVolumeSchema: FastifySchema = {
  description:
    "Attach a persistent S3 volume to a confidential deployment and mount it into every currently running job, at each op's target (by default `/mnt/nosana/volumes/<name>`), over whatever is there. Does not create a revision or redeploy; jobs that start later have the volume in their job definition.",
  tags: ["Deployments", "mcp"],
  headers: { $ref: "Headers" },
  params: {
    type: "object",
    properties: { deployment: { $ref: "PublicKey" } },
    required: ["deployment"],
  },
  body: AttachDeploymentVolumeBodySchema,
  response: {
    200: {
      description:
        "The attached volume (credentials redacted) and per-job mount outcomes. Check `jobs` for nodes that rejected or did not apply the mount.",
      content: { "application/json": { schema: DeploymentVolumeMutationResultSchema } },
    },
    400: {
      description: "Bad Request. Invalid volume config, invalid or overlapping op targets, too many volumes per job, or deployment is not confidential.",
      content: { "application/json": { schema: { $ref: "Error" } } },
    },
    401: {
      description: "Unauthorized. Invalid or missing authentication.",
      content: { "application/json": { schema: { $ref: "Error" } } },
    },
    404: {
      description: "Deployment not found.",
      content: { "application/json": { schema: { $ref: "Error" } } },
    },
    409: {
      description: "Conflict. A volume with this name is already attached to the deployment.",
      content: { "application/json": { schema: { $ref: "Error" } } },
    },
    500: {
      description: "Internal Server Error.",
      content: { "application/json": { schema: { $ref: "Error" } } },
    },
  },
  security: [{ Authorization: [] }],
};
