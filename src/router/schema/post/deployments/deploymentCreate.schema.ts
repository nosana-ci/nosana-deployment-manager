import { FastifySchema } from "fastify";
import { CloneType, Type, Static } from "@sinclair/typebox";

import { PublicKeySchema, type DeploymentSchema, type ErrorSchema } from "../../index.schema.js";

import { DeploymentStrategy } from "../../../../types/index.js";
import { DeploymentScheduleSchema } from "../../components/deploymentSchedule.schema.js";
import { SshPublicKeysSchema } from "../../components/ssh.schema.js";
import { RequirementsSchema, type DeploymentRequirements } from "../../components/requirements.schema.js";

export const DeploymentCreateBodySchema = Type.Intersect([
  Type.Object({
    idempotency_key: Type.Optional(Type.String({ minLength: 1, maxLength: 128, pattern: "^[a-zA-Z0-9:/_.-]+$", description: "Optional owner-scoped create key. A duplicate returns 409; omit for independent creates. Deleting the deployment releases the key." })),
    name: Type.String(),
    market: Type.Optional(CloneType(PublicKeySchema, {
      description: "Market to post every job in. Omit to post across markets: each job goes to the cheapest PREMIUM market with a node that meets `requirements`.",
    })),
    requirements: Type.Optional(RequirementsSchema),
    replicas: Type.Number({ minimum: 1, maximum: 100 }),
    confidential: Type.Optional(Type.Boolean()),
    autostart: Type.Optional(Type.Boolean({
      description: "If true, the deployment is started immediately after creation instead of being left as a DRAFT.",
    })),
    ssh_public_keys: Type.Optional(
      CloneType(SshPublicKeysSchema, {
        description:
          "SSH public keys granted access to this deployment's jobs. Takes precedence over an `ssh` block inside job_definition.",
      })
    ),
    job_definition: Type.Ref("JobDefinition")
  }),
  // A deployment funds from exactly one vault source: the owner's shared
  // (oldest) vault by default, an existing owned vault, or a newly created
  // dedicated vault. `vault` and `new_vault` are mutually exclusive — the
  // Type.Never cross-fields make a body containing both fail validation.
  Type.Union([
    Type.Object({
      vault: Type.Optional(PublicKeySchema),
      new_vault: Type.Optional(Type.Never()),
    }),
    Type.Object({
      new_vault: Type.Optional(Type.Boolean({
        description: "If true, a brand-new vault is created for this deployment instead of reusing the owner's shared (oldest) vault.",
      })),
      vault: Type.Optional(Type.Never()),
    }),
  ]),
  Type.Union([
    Type.Object({
      strategy: Type.Literal(DeploymentStrategy.SIMPLE),
      timeout: Type.Number({ minimum: 1, description: "Timeout in minutes, must be at least 1 minute." }),
    }),
    Type.Object({
      strategy: Type.Literal(DeploymentStrategy["SIMPLE-EXTEND"]),
      timeout: Type.Optional(Type.Number({
        minimum: 1,
        description: "Optional timeout in minutes (minimum 1). When omitted, jobs extend indefinitely using the market's max timeout until they end.",
      })),
    }),
    Type.Object({
      strategy: Type.Literal(DeploymentStrategy.SCHEDULED),
      timeout: Type.Number({ minimum: 1, description: "Timeout in minutes, must be at least 1 minute." }),
      schedule: DeploymentScheduleSchema,
    }),
    Type.Object({
      timeout: Type.Optional(Type.Number({
        minimum: 60,
        description: "Optional timeout in minutes (minimum 60). When omitted, jobs extend indefinitely using the market's max timeout until they end or an extension is rejected.",
      })),
      strategy: Type.Literal(DeploymentStrategy.INFINITE),
      rotation_time: Type.Optional(Type.Number({
        description: "Rotation time in minutes. When timeout is set, must be at least 10 minutes less than timeout to allow for proper rotation."
      })),
      startup_timeout: Type.Optional(Type.Number({
        minimum: 1,
        description:
          "Minutes a job has, from the moment a node starts running it, to open its network tunnel. A job that does not come online in time is stopped and replaced on another node. Must cover the image pull and any operations that run before the exposed one. Requires the job definition to expose at least one port.",
      })),
    })
  ]),
]);

export const DeploymentMetadataSchema = Type.Omit(DeploymentCreateBodySchema, [
  "job_definition",
]);

export type DeploymentCreateBody = Static<typeof DeploymentCreateBodySchema> & {
  timeout?: number; // Required for SIMPLE and SCHEDULED; optional for SIMPLE-EXTEND and INFINITE
  schedule?: string; // Optional for non-scheduled strategies
  rotation_time?: number; // Optional for non-infinite strategies
  startup_timeout?: number; // Optional, infinite strategy only
  vault?: string; // Only for the existing-vault variant
  new_vault?: boolean; // Only for the new-vault variant
  requirements?: DeploymentRequirements;
};

export type DeploymentCreateSuccess = DeploymentSchema;
export type DeploymentCreateError = ErrorSchema;

export const DeploymentCreateSchema: FastifySchema = {
  description: "Create a new deployment.",
  tags: ["Deployments", "mcp"],
  headers: {
    $ref: "Headers",
  },
  body: {
    $ref: "DeploymentCreateBody",
  },
  response: {
    200: {
      description: "Deployment created successfully.",
      content: {
        "application/json": {
          schema: {
            $ref: "Deployment",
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
    400: {
      description: "Invalid request body.",
      content: {
        "application/json": {
          schema: {
            $ref: "Error",
          },
        },
      },
    },
    409: {
      description: "A deployment with this creation key already exists.",
      content: { "application/json": { schema: { $ref: "Error" } } },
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
