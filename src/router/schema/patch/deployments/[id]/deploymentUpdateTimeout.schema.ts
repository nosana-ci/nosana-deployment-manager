import { FastifySchema } from "fastify";
import { Static, Type } from "@sinclair/typebox";
import { ErrorSchema } from "../../../index.schema";
import { DeploymentTimeoutSchema } from "../../../components/deploymentTimeout.schema.js";

const DeploymentUpdateTimeoutSuccess = Type.Object({
  timeout: Type.Union([Type.Number(), Type.Null()]),
  updated_at: Type.String(),
});

export type DeploymentUpdateTimeoutSuccess = Static<
  typeof DeploymentUpdateTimeoutSuccess
>;
export type DeploymentUpdateTimeoutError = ErrorSchema;

export const DeploymentUpdateTimeoutSchema: FastifySchema = {
  description: "Update deployment timeout. Pass null to unset timeout on INFINITE or SIMPLE-EXTEND deployments so jobs extend indefinitely.",
  tags: ["Deployments", "mcp"],
  headers: {
    $ref: "Headers",
  },
  params: {
    type: "object",
    properties: {
      deployment: {
        $ref: "PublicKey",
      },
    },
    required: ["deployment"],
  },
  body: Type.Object({
    timeout: DeploymentTimeoutSchema,
  }),
  response: {
    200: {
      description: "Deployment timeout updated successfully.",
      content: {
        "application/json": {
          schema: DeploymentUpdateTimeoutSuccess,
        },
      },
    },
    400: {
      description: "Invalid timeout for the deployment's strategy.",
      content: {
        "application/json": {
          schema: {
            $ref: "Error",
          },
        },
      },
    },
    401: {
      description: "Unauthorized. Invalid or missing authentication.",
      content: {
        "application/json": {
          schema: Type.Literal("Unauthorized"),
        },
      },
    },
    404: {
      description: "Deployment not found.",
      content: {
        "application/json": {
          schema: {
            $ref: "Error",
          },
        },
      },
    },
    500: {
      description: "Internal Server Error.",
      content: {
        "application/json": {
          schema: {
            $ref: "Error",
          },
        },
      },
    },
  },
  security: [
    {
      Authorization: [],
    },
  ],
};
