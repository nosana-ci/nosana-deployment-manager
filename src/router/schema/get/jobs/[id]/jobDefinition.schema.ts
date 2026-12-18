import { FastifySchema } from "fastify";
import { Type } from "@sinclair/typebox";
import { JobDefinition } from "@nosana/kit";

import type { ErrorSchema } from "../../../index.schema.js";

export type JobDefinitionHandlerSuccess = JobDefinition;
export type JobDefinitionHandlerError = ErrorSchema;

export const JobDefinitionHandlerSchema: FastifySchema = {
  description: "Returns the definition a confidential job runs: its deployment's active revision, with the deployment's SSH keys.",
  tags: ["Deployments Jobs", "mcp"],
  headers: {
    $ref: "HostHeaders",
  },
  response: {
    200: {
      description: "Job definition details.",
      content: {
        "application/json": {
          schema: {
            $ref: "JobDefinition",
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
    403: {
      description: "Forbidden. The job is no longer running.",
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
