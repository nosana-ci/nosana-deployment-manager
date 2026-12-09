import type { Db } from "mongodb";

import { scheduleTask } from "../../tasks/scheduleTask.js";
import { JobsRepository, TasksRepository } from "../../repositories/index.js";
import { computeRotationDueAt, SECONDS_PER_MINUTE } from "../../tasks/utils/timeoutBounds.js";
import { readExtendPlan, type ExtendPlan } from "../../tasks/task/extend/chain/readExtendPlan.js";
import { isRotationUnderway } from "../infinite/utils/isRotationUnderway.js";
import type { OnchainJob } from "../../kit/index.js";

import { OnEvent, type StrategyListener } from "../../client/listener/types.js";
import {
  type DeploymentDocument,
  DeploymentDocumentFields,
  DeploymentStatus,
  DeploymentStrategy,
  type JobsDocument,
  JobState,
  TaskStatus,
  TaskType,
} from "../../types/index.js";

type InfiniteDeployment = Extract<DeploymentDocument, { strategy: "INFINITE" }>;

/**
 * Reconciles RUNNING jobs when a deployment's `timeout` is updated or unset.
 *
 * Because the on-chain program caps every job at one `market.jobTimeout` of
 * unworked time, timeout increases can no longer be applied with a single
 * immediate arbitrary-size delta. Instead this reconciles each running job's
 * standard EXTEND chain (and, for INFINITE, its proactive rotation LIST):
 *
 *   - Extend still needed: ensure a pending EXTEND is due at
 *     `timeStart + onchain.timeout - buffer` (or shortly, when the job's chain
 *     state cannot be read, so the EXTEND task re-checks it).
 *   - Bounded timeout already met: delete any pending EXTEND so the job runs
 *     out naturally without further extends.
 *   - INFINITE rotation LIST: removed when `timeout` is unset (extend-forever
 *     mode), otherwise due `rotation_time` before the job's end.
 *
 * A job whose node rejected extensions is left to `handleExtensionRejected`,
 * which owns its rotation.
 */
export const deploymentTimeoutUpdate: StrategyListener<DeploymentDocument> = [
  OnEvent.UPDATE,
  async (deployment, db) => {
    const runningJobs = await JobsRepository.findAll({
      deployment: deployment.id,
      state: JobState.RUNNING,
    });

    for (const jobDoc of runningJobs) {
      const { plan, onchain } = await readExtendPlan(deployment, jobDoc.job);
      await reconcileExtendTask(db, deployment, jobDoc.job, plan);
      if (deployment.strategy === DeploymentStrategy.INFINITE) {
        await reconcileInfiniteRotation(db, deployment, jobDoc, onchain);
      }
    }
  },
  {
    fields: [DeploymentDocumentFields.TIMEOUT],
    filters: {
      status: { $eq: DeploymentStatus.RUNNING },
    },
  },
];

async function reconcileExtendTask(
  db: Db,
  deployment: DeploymentDocument,
  job: string,
  plan: ExtendPlan
): Promise<void> {
  if (plan.kind === "rejected") return;

  const pendingExtend = {
    deploymentId: deployment.id,
    job,
    task: TaskType.EXTEND,
    status: TaskStatus.PENDING,
  };
  if (plan.kind === "stop") {
    await TasksRepository.delete(pendingExtend);
    return;
  }

  const { matchedCount } = await TasksRepository.collection.updateOne(
    { ...pendingExtend, tx: null },
    { $set: { due_at: plan.at } }
  );
  if (matchedCount > 0) return;

  await scheduleTask(db, TaskType.EXTEND, deployment.id, deployment.status, plan.at, {
    job,
    idempotent: true,
  });
}

async function reconcileInfiniteRotation(
  db: Db,
  deployment: InfiniteDeployment,
  jobDoc: JobsDocument,
  onchain: OnchainJob | null
): Promise<void> {
  if (jobDoc.extension_rejected || onchain?.extensionRejected) return;

  const { job } = jobDoc;
  const pendingRotation = {
    deploymentId: deployment.id,
    job,
    task: TaskType.LIST,
    status: TaskStatus.PENDING,
    tx: null,
  };

  if (deployment.timeout === undefined) {
    await TasksRepository.delete(pendingRotation);
    return;
  }

  // The chain cannot shorten a job, so a lowered timeout lets it run out the
  // lifetime already paid for: rotating before that would waste it, and would
  // replace every older replica at once.
  const paidMinutes = onchain ? Number(onchain.timeout) / SECONDS_PER_MINUTE : 0;
  const dueAt = computeRotationDueAt(
    jobDoc.time_start,
    Math.max(deployment.timeout, paidMinutes),
    deployment.rotation_time
  );

  const { matchedCount } = await TasksRepository.collection.updateOne(
    { ...pendingRotation, handoff_of: { $exists: false } },
    { $set: { due_at: dueAt } }
  );
  if (matchedCount > 0 || (await isRotationUnderway(deployment, job))) return;

  await scheduleTask(db, TaskType.LIST, deployment.id, deployment.status, dueAt, {
    job,
    limit: 1,
    idempotent: true,
  });
}
