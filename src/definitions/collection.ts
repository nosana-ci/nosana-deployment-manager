import { Collections, DeploymentDocument, DeploymentVolumeDocument, EventDocument, VaultDocument, JobsDocument, TaskDocument, DeploymentLockDocument, RevisionDocument, JobResultsDocument, FrpsEndpointStatusDocument, VolumeDocument } from "../types/index.js";

export const NosanaCollections = {
  DEPLOYMENTS: "deployments",
  EVENTS: "events",
  VAULTS: "vaults",
  JOBS: "jobs",
  TASKS: "tasks",
  TASK_LOCKS: "task_locks",
  REVISIONS: "revisions",
  RESULTS: "results",
  FRPS_ENDPOINT_STATUS: "frps_endpoint_status",
  VOLUMES: "volumes",
  DEPLOYMENT_VOLUMES: "deployment_volumes",
} as const;

export type NosanaCollectionName = keyof typeof NosanaCollections;

export const CollectionsNames: Array<keyof Collections> = Object.values(NosanaCollections);

// Map collection names to their document types for repository pattern
export type CollectionsMap = {
  deployments: DeploymentDocument;
  events: EventDocument;
  vaults: VaultDocument;
  jobs: JobsDocument;
  tasks: TaskDocument;
  task_locks: DeploymentLockDocument;
  revisions: RevisionDocument;
  results: JobResultsDocument;
  frps_endpoint_status: FrpsEndpointStatusDocument;
  volumes: VolumeDocument;
  deployment_volumes: DeploymentVolumeDocument;
};
