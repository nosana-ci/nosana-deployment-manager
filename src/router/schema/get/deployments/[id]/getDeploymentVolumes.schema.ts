import { FastifySchema } from "fastify";
import { Static, Type } from "@sinclair/typebox";

import { DeploymentVolumeSummarySchema } from "../../../components/volume.schema.js";
import type { ErrorSchema } from "../../../index.schema.js";

export const GetDeploymentVolumesSuccessSchema = Type.Object({
  volumes: Type.Array(DeploymentVolumeSummarySchema),
});

export type GetDeploymentVolumesSuccess = Static<typeof GetDeploymentVolumesSuccessSchema>;
export type GetDeploymentVolumesError = ErrorSchema;

export const GetDeploymentVolumesSchema: FastifySchema = {
  description:
    "List persistent volumes attached to a deployment. Credentials are never returned.",
  tags: ["Deployments", "mcp"],
  headers: { $ref: "Headers" },
  params: {
    type: "object",
    properties: { deployment: { $ref: "PublicKey" } },
    required: ["deployment"],
  },
  response: {
    200: {
      description: "Volumes currently attached to the deployment (credentials redacted).",
      content: { "application/json": { schema: GetDeploymentVolumesSuccessSchema } },
    },
    401: {
      description: "Unauthorized. Invalid or missing authentication.",
      content: { "application/json": { schema: { $ref: "Error" } } },
    },
    404: {
      description: "Deployment not found.",
      content: { "application/json": { schema: { $ref: "Error" } } },
    },
    500: {
      description: "Internal Server Error.",
      content: { "application/json": { schema: { $ref: "Error" } } },
    },
  },
  security: [{ Authorization: [] }],
};
