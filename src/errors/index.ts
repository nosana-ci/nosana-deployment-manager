import { MAX_VOLUMES_PER_JOB } from "@nosana/kit";

export function errorFormatter(
  customMessage: string,
  errorObject: { error: string } | undefined
) {
  if (errorObject?.error) {
    throw new Error(`${customMessage}: ${errorObject.error}`);
  }
  throw new Error(customMessage);
}

export const ErrorMessages = {
  generic: {
    INVALID_BODY: "Invalid request body.",
    INTERNAL_SERVER_ERROR: "Internal server error.",
    SOMETHING_WENT_WRONG: "Ops something went wrong, please again.",
  },
  deployments: {
    NOT_FOUND: "Deployment not found.",
    ARCHIVED: "Cannot modify an archived deployment.",
    FAILED_TO_CREATE: "Failed to create deployment.",
    INCORRECT_STATE: "Deployment is in the incorrect state.",
    INCORRECT_STRATEGY: "Deployment is using an incorrect strategy.",
    FAILED_TO_UPDATE_SCHEDULE: "Failed to update deployment schedule.",
    FAILED_STARTING: "Failed to start deployment.",
    FAILED_TO_STOP: "Failed to stop deployment.",
    FAILED_TO_ARCHIVE: "Failed to archive deployment.",
    FAILED_TO_DELETE: "Failed to delete deployment.",
    FAILED_TIMEOUT_UPDATE: "Failed to update deployment timeout.",
    FAILED_STARTUP_TIMEOUT_UPDATE: "Failed to update deployment startup timeout.",
    FAILED_REPLICA_COUNT_UPDATE: "Failed to update deployment replica count",
    FAILED_NAME_UPDATE: "Failed to update deployment name.",
    FAILED_TO_CREATE_NEW_REVISION: "Failed to create a new deployment revision.",
    INVALID_ACTIVE_REVISION: "The specified revision does not exist.",
    REVISION_ALREADY_ACTIVE: "The specified revision is already active.",
    INVALID_ROTATION_TIME: "Rotation time must be at least 10 minutes less than timeout.",
    ROTATION_TIME_TOO_SHORT: "Rotation time must be at least 5 minutes.",
    INVALID_TIMEOUT: "Timeout for infinite deployments must be at least 1 hour.",
    TIMEOUT_REQUIRED: "Timeout is required for simple and scheduled deployments.",
    STARTUP_TIMEOUT_WITHOUT_ENDPOINTS:
      "Startup timeout requires the job definition to expose at least one port; without one the job can never report that it came online.",
    FAILED_TO_UPDATE_SSH_KEYS: "Failed to update deployment SSH keys.",
    FAILED_TO_DUPLICATE: "Failed to duplicate deployment.",
    FAILED_MARKET_UPDATE: "Failed to update deployment market.",
    FAILED_REQUIREMENTS_UPDATE: "Failed to update deployment requirements.",
    VOLUMES_REQUIRE_CONFIDENTIAL: "Persistent S3 volumes require a confidential deployment.",
    VOLUME_NOT_FOUND: "Volume not found on deployment.",
    VOLUME_ALREADY_EXISTS: "A volume with this name is already attached to the deployment.",
    VOLUME_IN_USE_BY_REVISION:
      "Cannot detach volume while the active revision's operations still mount it; create a revision without that mount first.",
    VOLUME_LIMIT_REACHED: `Maximum of ${MAX_VOLUMES_PER_JOB} volumes mounted per job reached.`,
    FAILED_TO_UPDATE_VOLUMES: "Failed to update deployment volumes.",
  },
  job: {
    NOT_FOUND: "Job not found.",
    JOB_NOT_RUNNING: "Job is no longer running.",
    JOB_RESULTS_NOT_FOUND: "Job results not found",
    JOB_NOT_COMPLETED: "This job has not yet completed",
    JOB_ALREADY_COMPLETED: "Job has already been completed.",
    FAILED_TO_SAVE_RESULTS: "Failed to save the jobs results.",
    FAILED_TO_FIND_JOB_DEFINITION: "Failed to find the jobs definition.",
    FAILED_TO_FIND_DEPLOYMENT: "Failed to find the deployments job definition.",
  },
  vaults: {
    NOT_FOUND: "Vault not found.",
    NOT_EMPTY: "Vault must be empty. Please withdraw all funds.",
    FAILED_TO_CREATE: "Failed to create vault.",
    FAILED_TO_ARCHIVE: "Failed to archive vault.",
    FAILED_TO_FIND_KEY: "Could not find vault.",
    FAILED_TO_UPDATE_BALANCE: "Could not update vaults balance.",
    WITHDRAW_NO_FUNDS: "Vault has no funds to withdraw.",
    WITHDRAW_NOSANA_API_KEY_VAULT: "Cannot withdraw from a vault containing a Nosana API key.",
  },
};
