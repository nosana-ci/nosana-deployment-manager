import { FastifySchema } from "fastify";

import {
  DeploymentVolumeDetachResultSchema,
  VolumeNameSchema,
} from "../../../components/volume.schema.js";

export const DeploymentDetachVolumeSchema: FastifySchema = {
  description:
    "Detach a persistent volume from a deployment and flush/unmount it on every currently running job. Jobs that start later no longer have it in their job definition.",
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
  response: {
    200: {
      description:
        "The volume was detached from the deployment. Check `jobs` for per-job unmount and flush outcomes.",
      content: { "application/json": { schema: DeploymentVolumeDetachResultSchema } },
    },
    400: {
      description: "Bad Request. Invalid volume name.",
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
    409: {
      description: "Conflict. The active revision's operations still mount this volume.",
      content: { "application/json": { schema: { $ref: "Error" } } },
    },
    500: {
      description: "Internal Server Error.",
      content: { "application/json": { schema: { $ref: "Error" } } },
    },
  },
  security: [{ Authorization: [] }],
};
