import type { Collection } from "mongodb";

import type { DeploymentRequirements } from "../router/schema/components/requirements.schema.js";

export const DeploymentStatus = {
  DRAFT: "DRAFT",
  ERROR: "ERROR",
  STARTING: "STARTING",
  RUNNING: "RUNNING",
  STOPPING: "STOPPING",
  STOPPED: "STOPPED",
  INSUFFICIENT_FUNDS: "INSUFFICIENT_FUNDS",
  ARCHIVED: "ARCHIVED",
} as const;

export type DeploymentStatus = (typeof DeploymentStatus)[keyof typeof DeploymentStatus];

export const DeploymentStrategy = {
  SIMPLE: "SIMPLE",
  "SIMPLE-EXTEND": "SIMPLE-EXTEND",
  SCHEDULED: "SCHEDULED",
  INFINITE: "INFINITE",
} as const;

export type DeploymentStrategy = (typeof DeploymentStrategy)[keyof typeof DeploymentStrategy];

export type DeploymentDocument =
  | ({
    strategy: "SCHEDULED";
    schedule: string;
    timeout: number;
    rotation_time?: never;
    startup_timeout?: never;
  } & DeploymentDocumentBase)
  | ({
    strategy: "SIMPLE";
    timeout: number;
    schedule?: never;
    rotation_time?: never;
    startup_timeout?: never;
  } & DeploymentDocumentBase)
  | ({
    strategy: "SIMPLE-EXTEND";
    timeout?: number;
    schedule?: never;
    rotation_time?: never;
    startup_timeout?: never;
  } & DeploymentDocumentBase)
  | ({
    strategy: "INFINITE";
    timeout?: number;
    rotation_time: number;
    schedule?: never;
    startup_timeout?: number;
  } & DeploymentDocumentBase);

export const DeploymentDocumentFields: Record<
  Uppercase<keyof DeploymentDocument>,
  keyof DeploymentDocument
> = {
  IDEMPOTENCY_KEY: "idempotency_key",
  ID: "id",
  VAULT: "vault",
  MARKET: "market",
  REQUIREMENTS: "requirements",
  OWNER: "owner",
  NAME: "name",
  STATUS: "status",
  REPLICAS: "replicas",
  TIMEOUT: "timeout",
  ENDPOINTS: "endpoints",
  ACTIVE_REVISION: "active_revision",
  CONFIDENTIAL: "confidential",
  CREATED_AT: "created_at",
  UPDATED_AT: "updated_at",
  STRATEGY: "strategy",
  SCHEDULE: "schedule",
  ROTATION_TIME: "rotation_time",
  STARTUP_TIMEOUT: "startup_timeout",
  RAPID_STREAK: "rapid_streak",
  RUN: "run",
  NEXT_RETRY_AT: "next_retry_at",
  SSH_PUBLIC_KEYS: "ssh_public_keys",
};

export type DeploymentCollection = Collection<DeploymentDocument>;

export type DeploymentDocumentBase = {
  /** Internal create deduplication key; deliberately absent from response schemas. */
  idempotency_key?: string;
  id: string; // Deployment PublicKey
  vault: string; // Vault PublicKey
  market: string | null; // Market PublicKey; null: any PREMIUM market, cheapest first
  requirements: DeploymentRequirements | null;
  owner: string; // Owners PublicKey
  name: string;
  status: DeploymentStatus;
  replicas: number;
  timeout?: number;
  endpoints: Endpoint[];
  active_revision: number;
  confidential: boolean;
  created_at: Date;
  updated_at: Date;
  /**
   * Consecutive rapid-completion rounds (INFINITE): each rapid round throttles
   * the next LIST with an escalating cooldown; reset by a healthy job. At
   * `rapid_completion_max_streak` the deployment is stopped to protect funds.
   */
  rapid_streak?: number;
  /**
   * How many times the deployment was started: bumped in the same write that
   * moves it to STARTING (see `startDeploymentUpdate`). A LIST belongs to the
   * run it was scheduled in and is wanted only in that run, so one left over
   * from before a stop and restart never tops back up. Absent until the first
   * start.
   */
  run?: number;
  /**
   * When a transiently-failing task is next due to retry (a handled
   * LIST/EXTEND/STOP error or a rapid-completion throttle). Soft, for UI/tracing
   * only — the deployment stays RUNNING while it waits; cleared on success.
   */
  next_retry_at?: Date;
  /**
   * SSH public keys granted access to this deployment's jobs. Kept OFF the
   * stored revision `job_definition` so rotating a key never creates a
   * revision or rolls the jobs. They still reach every job: the write paths
   * merge them into the active revision's pin (`ipfs_definition_hash`), the
   * job-definition route merges them into what confidential nodes fetch, and
   * a rotation pushes them to the nodes of jobs already running. Present iff
   * keys are configured — revoking removes the field.
   */
  ssh_public_keys?: string[];
};

export type Endpoint = {
  opId: string;
  port: number | string;
  url: string;
  online: boolean;
};
