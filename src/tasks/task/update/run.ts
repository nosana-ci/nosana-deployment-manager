import type { Db } from "mongodb";

import { VaultWorker } from "../../../worker/Worker.js";
import { getRepository } from "../../../repositories/index.js";
import { injectSsh } from "../../../ssh/index.js";
import { scheduleTask } from "../../scheduleTask.js";
import {
  injectS3Volumes,
  loadDeploymentVolumeEntries,
  resolveHotMountOps,
} from "../../../volumes/index.js";
import { applyRetryState, clearRetryState, retryDelayMs } from "../retry/index.js";
import { selectJobsToUpdate } from "./selectJobsToUpdate.js";

import { TaskType, type OutstandingTasksDocument, type TaskRunResult } from "../../../types/index.js";
import type { JobDefinitionPush, UpdateWorkerData, UpdateWorkerMessage } from "./worker.js";

/** A node refusing the new definition is retried like any task error, never as a funds shortfall. */
const UPDATE_RETRY_SIGNAL = { insufficientFunds: false };

/**
 * Brings the deployment's running jobs to its active revision in place: each
 * node is sent the revision's definition and runs it instead of the current
 * one, on the same job, so its on-chain timeout, EXTEND chain and rotation are
 * untouched. A job its node took it for moves to the active revision; while
 * any node has not, the task retries on the usual backoff.
 */
export async function runUpdateTask(
  _db: Db,
  task: OutstandingTasksDocument,
  signal: AbortSignal
): Promise<TaskRunResult> {
  const { deployment } = task;
  const targets = selectJobsToUpdate(task.jobs, deployment.active_revision);
  if (targets.length === 0) return { outcome: "COMPLETED", successCount: 0 };

  const revision = await getRepository("revisions").collection.findOne(
    { deployment: deployment.id, revision: deployment.active_revision },
    { projection: { job_definition: 1 } }
  );
  if (!revision) throw new Error(`Revision ${deployment.active_revision} of ${deployment.id} not found`);

  const volumeEntries = await loadDeploymentVolumeEntries(
    {
      volumes: getRepository("volumes").collection,
      deployment_volumes: getRepository("deployment_volumes").collection,
    },
    deployment.id
  );
  const volumes = Object.fromEntries(volumeEntries.map((entry) => [entry.name, entry.volume]));
  const definition = injectS3Volumes(
    injectSsh(revision.job_definition, deployment.ssh_public_keys),
    volumes
  );
  const needsVolumeSync = volumeEntries.some(
    (entry) => resolveHotMountOps(entry.name, entry.ops, revision.job_definition).length > 0
  );

  const pushes = await pushDefinition(
    {
      vault: deployment.vault.vault_key,
      definition,
      jobs: targets.map(({ job }) => job),
    },
    signal
  );
  if (!pushes) return { outcome: "ABORTED", successCount: 0 };

  const { updated, failed } = await recordPushes(_db, task, pushes, needsVolumeSync);
  const deployments = getRepository("deployments").collection;
  if (failed) {
    const delayMs = retryDelayMs(task, {}, UPDATE_RETRY_SIGNAL);
    await applyRetryState(deployments, deployment.id, UPDATE_RETRY_SIGNAL, delayMs);
    return { outcome: "RETRY", successCount: updated, retryAfterMs: delayMs };
  }

  if ((task.inflight_retries ?? 0) > 0) await clearRetryState(deployments, deployment.id);
  return { outcome: "COMPLETED", successCount: updated };
}

/** The pushes the worker made, or null when the lease ended first. */
function pushDefinition(data: UpdateWorkerData, signal: AbortSignal): Promise<JobDefinitionPush[] | null> {
  return new Promise((resolve, reject) => {
    const worker = new VaultWorker<UpdateWorkerData>("../tasks/task/update/worker.js", { workerData: data });
    const abort = () => {
      void worker.terminate();
      resolve(null);
    };
    signal.addEventListener("abort", abort, { once: true });

    worker.on("message", (message: UpdateWorkerMessage) => {
      signal.removeEventListener("abort", abort);
      if (message.event === "PUSHED") resolve(message.pushes);
      else reject(new Error(message.error));
    });
    worker.on("error", reject);
  });
}

/**
 * Moves each job its node took the definition for to the active revision, and
 * records what each node did as a deployment event. The move is fenced on the
 * revision the job was on, so it never overwrites one the job got elsewhere
 * meanwhile. A job whose node no longer runs it needs nothing: its end
 * reaches the deployment through the chain.
 * @returns how many jobs were updated, and whether any node did not take it.
 */
async function recordPushes(
  db: Db,
  task: OutstandingTasksDocument,
  pushes: JobDefinitionPush[],
  needsVolumeSync: boolean
): Promise<{ updated: number; failed: boolean }> {
  const jobs = getRepository("jobs").collection;
  const events = getRepository("events").collection;
  const { id, active_revision, status } = task.deployment;
  const revisionOf = new Map(task.jobs.map(({ job, revision }) => [job, revision]));
  const now = new Date();
  const event = (type: string, message: string) =>
    events.insertOne({ deploymentId: id, category: "Deployment", type, message, created_at: now });

  await Promise.all(
    pushes.map(async (push) => {
      if (push.outcome === "GONE") return;
      if (push.outcome === "FAILED") {
        await event(
          "JOB_DEFINITION_UPDATE_FAILED",
          `Job ${push.job} could not be updated to revision ${active_revision}, retrying: ${push.error}`
        );
        return;
      }
      await jobs.updateOne(
        { job: push.job, revision: revisionOf.get(push.job) },
        { $set: { revision: active_revision, updated_at: now } }
      );
      await event("JOB_DEFINITION_UPDATED", `Job ${push.job} now runs revision ${active_revision}, updated in place.`);
      if (needsVolumeSync) {
        await scheduleTask(db, TaskType.SYNC_VOLUMES, id, status, now, {
          job: push.job,
          idempotent: true,
        });
      }
    })
  );

  return {
    updated: pushes.filter(({ outcome }) => outcome === "UPDATED").length,
    failed: pushes.some(({ outcome }) => outcome === "FAILED"),
  };
}
