import type { DeploymentCollection } from "./deployment.js";
import type { EventsCollection } from "./event.js";
import type { VaultCollection } from "./vault.js";
import type { RevisionCollection } from "./revision.js";
import type { JobsCollection, JobResultsCollection } from "./job.js";
import type { TasksCollection, DeploymentLocksCollection } from "./task.js";
import type { FrpsEndpointStatusCollection } from "./frps.js";
import type { DeploymentVolumesCollection, VolumesCollection } from "./volume.js";

export type Collections = {
  deployments: DeploymentCollection;
  events: EventsCollection;
  vaults: VaultCollection;
  tasks: TasksCollection;
  task_locks: DeploymentLocksCollection;
  jobs: JobsCollection;
  revisions: RevisionCollection;
  results: JobResultsCollection;
  frps_endpoint_status: FrpsEndpointStatusCollection;
  volumes: VolumesCollection;
  deployment_volumes: DeploymentVolumesCollection;
};
