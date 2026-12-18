import { FastifySchema } from "fastify";

import {
  DeploymentVolumeMutationResultSchema,
  UpdateDeploymentVolumeBodySchema,
  VolumeNameSchema,
} from "../../../components/volume.schema.js";

export const DeploymentUpdateVolumeSchema: FastifySchema = {
  description:
    "Update an attached deployment volume's S3 configuration/credentials and/or op targets, remounting it (unmount then mount) in every currently running job. Jobs that start later have the updated volume in their job definition.",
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
        "The updated volume (credentials redacted) and per-job remount outcomes.",
      content: { "application/json": { schema: DeploymentVolumeMutationResultSchema } },
    },
    400: {
      description: "Bad Request. Invalid volume config, invalid or overlapping op targets, or empty update body.",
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
