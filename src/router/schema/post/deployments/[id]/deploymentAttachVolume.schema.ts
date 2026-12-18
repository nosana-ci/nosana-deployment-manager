import { FastifySchema } from "fastify";

import {
  AttachDeploymentVolumeBodySchema,
  DeploymentVolumeMutationResultSchema,
} from "../../../components/volume.schema.js";

export const DeploymentAttachVolumeSchema: FastifySchema = {
  description:
    "Attach a persistent S3 volume to a confidential deployment and hot-mount it on every currently running job, at each op's target (by default under `/mnt/nosana/volumes`). Does not create a revision or redeploy; newly started jobs also receive the volume automatically.",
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
        "The attached volume (credentials redacted) and per-job hot-mount outcomes. Check `jobs` for nodes that rejected or did not apply the mount.",
      content: { "application/json": { schema: DeploymentVolumeMutationResultSchema } },
    },
    400: {
      description: "Bad Request. Invalid volume config, invalid op targets, or deployment is not confidential.",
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
