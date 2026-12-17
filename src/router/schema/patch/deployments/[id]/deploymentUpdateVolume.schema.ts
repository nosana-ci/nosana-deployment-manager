import { FastifySchema } from "fastify";

import {
  DeploymentVolumeMutationResultSchema,
  UpdateDeploymentVolumeBodySchema,
  VolumeNameSchema,
} from "../../../components/volume.schema.js";

export const DeploymentUpdateVolumeSchema: FastifySchema = {
  description:
    "Update an attached deployment volume's S3 configuration/credentials and/or hot-mount op targets, hot-swapping it (unmount then mount) on every currently running job.",
  tags: ["Deployments", "mcp"],
  headers: { $ref: "Headers" },
  params: {
    type: "object",
    properties: {
      deployment: { $ref: "PublicKey" },
      name: VolumeNameSchema,
    },
    required: ["deployment", "name"],
  },
  body: UpdateDeploymentVolumeBodySchema,
  response: {
    200: {
      description:
        "The updated volume (credentials redacted) and per-job hot-swap outcomes.",
      content: { "application/json": { schema: DeploymentVolumeMutationResultSchema } },
    },
    400: {
      description: "Bad Request. Invalid volume config, invalid op targets, or empty update body.",
      content: { "application/json": { schema: { $ref: "Error" } } },
    },
    401: {
      description: "Unauthorized. Invalid or missing authentication.",
      content: { "application/json": { schema: { $ref: "Error" } } },
    },
    404: {
      description: "Deployment or volume not found.",
      content: { "application/json": { schema: { $ref: "Error" } } },
    },
    500: {
      description: "Internal Server Error.",
      content: { "application/json": { schema: { $ref: "Error" } } },
    },
  },
  security: [{ Authorization: [] }],
};
