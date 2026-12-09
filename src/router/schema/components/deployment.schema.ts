import { Static, Type } from "@sinclair/typebox";

import { PublicKeySchema } from "./publicKey.schema.js";
import { EndpointSchema } from "./endpoint.schema.js";
import { RequirementsSchema } from "./requirements.schema.js";

import { DeploymentStatus, DeploymentStrategy } from "../../../types/index.js";

export const DeploymentStatusSchema = Type.Union(
  Object.values(DeploymentStatus).map((val) => Type.Literal(val))
);

export type DeploymentStatusSchema = Static<typeof DeploymentStatusSchema>;

export const DeploymentStrategySchema = Type.Union(
  Object.values(DeploymentStrategy).map((val) => Type.Literal(val))
);

export type DeploymentStrategySchema = Static<typeof DeploymentStrategySchema>;

export const DeploymentSchema = Type.Intersect([
  Type.Object({
    id: Type.String(),
    name: Type.String(),
    vault: PublicKeySchema,
    market: Type.Union([PublicKeySchema, Type.Null()]),
    requirements: Type.Union([RequirementsSchema, Type.Null()]),
    owner: PublicKeySchema,
    status: DeploymentStatusSchema,
    replicas: Type.Number({ minimum: 0 }),
    endpoints: Type.Array(EndpointSchema),
    confidential: Type.Boolean(),
    active_revision: Type.Number({ minimum: 0 }),
    active_jobs: Type.Number({ minimum: 0 }),
    created_at: Type.String({ format: "date-time" }),
    updated_at: Type.String({ format: "date-time" }),
  }),
  Type.Union([
    Type.Object({
      strategy: Type.Literal(DeploymentStrategy.SIMPLE),
      timeout: Type.Number({ minimum: 1 }),
    }),
    Type.Object({
      strategy: Type.Literal(DeploymentStrategy["SIMPLE-EXTEND"]),
      timeout: Type.Optional(Type.Number({ minimum: 1 })),
    }),
    Type.Object({
      strategy: Type.Literal(DeploymentStrategy.SCHEDULED),
      timeout: Type.Number({ minimum: 1 }),
      schedule: Type.String({
        description: "Cron expression for scheduled deployments",
        pattern: "^\\s*(\\S+)\\s+(\\S+)\\s+(\\S+)\\s+(\\S+)\\s+(\\S+)\\s*$",
      }),
    }),
    Type.Object({
      timeout: Type.Optional(Type.Number({ minimum: 60 })),
      strategy: Type.Literal(DeploymentStrategy.INFINITE),
      rotation_time: Type.Number(),
      startup_timeout: Type.Optional(Type.Number({ minimum: 1 })),
    }),
  ]),
]);
export type DeploymentSchema = Static<typeof DeploymentSchema>;

export const DeploymentsSchema = Type.Array(DeploymentSchema);
export type DeploymentsSchema = Static<typeof DeploymentsSchema>;
