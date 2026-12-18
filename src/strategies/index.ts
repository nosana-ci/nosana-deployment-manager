import {
  deploymentMarketUpdate,
  deploymentReplicaUpdate,
  deploymentReservationTermsUpdate,
  deploymentRevisionUpdate,
  deploymentStatusStartingUpdate,
  deploymentStatusStoppingUpdate,
  deploymentTimeoutUpdate,
  jobEndpointStatusUpdate,
  jobExtensionRejectedUpdate,
  jobRunningExtendUpdate,
  jobRunningOutdatedRevisionUpdate,
  jobRunningVolumesSync,
} from "./all/index.js";
import {
  infiniteJobRunningUpdate,
  infiniteJobStateCompletedOrStopUpdate,
} from "./infinite/index.js";
import { deploymentScheduleUpdate } from "./scheduled/index.js";

import type { StrategyListener } from "../client/listener/types.js";
import type { DeploymentDocument, JobsDocument } from "../types/index.js";
import { jobAllActiveJobsStop } from "./all/jobAllActiveJobsStop.js";

interface StrategyListeners {
  deployments: StrategyListener<DeploymentDocument>[];
  jobs: StrategyListener<JobsDocument>[];
}

export const strategyListeners: StrategyListeners = {
  deployments: [
    deploymentMarketUpdate,
    deploymentReplicaUpdate,
    deploymentReservationTermsUpdate,
    deploymentRevisionUpdate,
    deploymentStatusStartingUpdate,
    deploymentStatusStoppingUpdate,
    deploymentScheduleUpdate,
    deploymentTimeoutUpdate,
  ],
  jobs: [
    jobAllActiveJobsStop,
    jobEndpointStatusUpdate,
    jobRunningExtendUpdate,
    jobRunningOutdatedRevisionUpdate,
    jobRunningVolumesSync,
    jobExtensionRejectedUpdate,
    infiniteJobRunningUpdate,
    infiniteJobStateCompletedOrStopUpdate,
  ],
};
