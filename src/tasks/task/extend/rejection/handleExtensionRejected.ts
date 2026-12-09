import type { Db } from "mongodb";

import {
  EventsRepository,
  JobsRepository,
  TasksRepository,
} from "../../../../repositories/index.js";
import { scheduleTask } from "../../../scheduleTask.js";
import { isTaskWanted } from "../../../queue/wanted/index.js";
import { isActiveInfiniteDeployment } from "../../../../strategies/infinite/utils/isActiveInfiniteDeployment.js";

import {
  DeploymentDocument,
  EventType,
  TaskStatus,
  TaskType,
} from "../../../../types/index.js";

const EXTENSION_REJECTED_MARKERS = [
  "JobExtensionRejected",
  "rejected further extensions",
  '"Custom":6025',
  "custom program error: 0x1789",
  "Error Number: 6025",
];

export function isExtensionRejectedError(error: string): boolean {
  return EXTENSION_REJECTED_MARKERS.some((marker) => error.includes(marker));
}

/**
 * React to a node rejecting further extensions on a running job (detected
 * either proactively via on-chain `job.extensionRejected` or reactively when an
 * EXTEND task fails).
 *
 * Idempotent across concurrent detections (monitor + extend runner):
 *   1. Marks `extension_rejected: true` on the job so multi-replica overcount
 *      stops retire this job rather than a healthy sibling.
 *   2. Cancels any pending EXTEND tasks for this job.
 *   3. For active INFINITE deployments, immediately
 *      schedules (or expedites to now) the job's rotation LIST so a replacement
 *      starts before the job's remaining period expires.
 *   4. Emits `JOB_EXTENSION_REJECTED` once (gated on actually changing state).
 */
export async function handleExtensionRejected(
  db: Db,
  deployment: Pick<DeploymentDocument, "id" | "status" | "strategy" | "active_revision" | "run">,
  job: string
): Promise<void> {
  const { modifiedCount } = await JobsRepository.collection.updateOne(
    { job, extension_rejected: { $ne: true } },
    { $set: { extension_rejected: true, updated_at: new Date() } }
  );
  const marked = modifiedCount > 0;

  const { deletedCount } = await TasksRepository.delete({
    deploymentId: deployment.id,
    task: TaskType.EXTEND,
    job,
    status: TaskStatus.PENDING,
  });
  const cancelledPendingExtend = deletedCount > 0;

  let rotated = false;
  const shouldRotate = isActiveInfiniteDeployment(deployment as DeploymentDocument);

  if (shouldRotate) {
    rotated = await scheduleOrExpediteRotation(db, deployment, job);
  }

  if (marked || cancelledPendingExtend || rotated) {
    await EventsRepository.create({
      category: EventType.DEPLOYMENT,
      deploymentId: deployment.id,
      type: "JOB_EXTENSION_REJECTED",
      message: shouldRotate
        ? `Node rejected further extensions for job ${job}: scheduling immediate rotation.`
        : `Node rejected further extensions for job ${job}: stopping further extensions.`,
      created_at: new Date(),
    });
  }
}

async function scheduleOrExpediteRotation(
  db: Db,
  deployment: Pick<DeploymentDocument, "id" | "status" | "active_revision" | "run">,
  job: string
): Promise<boolean> {
  const now = new Date();
  const existing = await TasksRepository.findOne({
    deploymentId: deployment.id,
    task: TaskType.LIST,
    job,
  });

  if (existing && isTaskWanted(existing, deployment, true)) {
    if (existing.status === TaskStatus.PENDING && existing.due_at.getTime() > now.getTime()) {
      const { modifiedCount } = await TasksRepository.collection.updateOne(
        { _id: existing._id, status: TaskStatus.PENDING, due_at: { $gt: now } },
        { $set: { due_at: now } }
      );
      return modifiedCount > 0;
    }
    return false;
  }

  return scheduleTask(db, TaskType.LIST, deployment.id, deployment.status, now, {
    job,
    limit: 1,
    idempotent: true,
  });
}
