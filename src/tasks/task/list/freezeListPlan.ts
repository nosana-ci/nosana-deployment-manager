import { resolveListDefinitionHash } from "./resolveDefinitionHash.js";

import { DeploymentStrategy } from "../../../types/index.js";
import type { OutstandingTasksDocument, TasksCollection, TaskDocument } from "../../../types/index.js";

/** A LIST task whose plan is fixed: the revision it lists, how many jobs, and the definition it posts. */
export type PlannedListTask = OutstandingTasksDocument &
  Required<Pick<TaskDocument, "active_revision" | "target_count" | "ipfs_definition_hash">>;

/**
 * Fix a LIST's plan on its first attempt, all together: the revision active
 * then, the number of jobs it lists and that revision's definition hash. A
 * reclaimed task re-posts the identical payload (the API batch path's
 * idempotency key demands it) with every slot on the same definition, even
 * after an SSH key change re-pins the revision's hash in place.
 */
export async function freezeListPlan(tasks: TasksCollection, task: OutstandingTasksDocument): Promise<PlannedListTask> {
  const { active_revision, target_count, ipfs_definition_hash } = task;
  if (active_revision != null && target_count != null && ipfs_definition_hash != null) {
    return { ...task, active_revision, target_count, ipfs_definition_hash };
  }

  const revision = active_revision ?? task.deployment.active_revision;
  const plan = {
    active_revision: revision,
    target_count: target_count ?? computeListTarget(task),
    ipfs_definition_hash: ipfs_definition_hash ?? resolveListDefinitionHash(task.deployment, task.revisions, revision),
  };
  await tasks.updateOne({ _id: task._id }, { $set: plan });
  return { ...task, ...plan };
}

/**
 * How many jobs the LIST creates. Each cron firing of a SCHEDULED deployment
 * posts a full set; otherwise the task brings the deployment up to `replicas`.
 * Every active job counts, whatever revision it runs: a running one is updated
 * in place, and one a revision change delists is relisted by its STOP's hand-off.
 */
function computeListTarget(task: OutstandingTasksDocument): number {
  if (task.limit != null) return task.limit;
  const { replicas, strategy } = task.deployment;
  if (strategy === DeploymentStrategy.SCHEDULED) return replicas;
  return Math.max(0, replicas - task.jobs.length);
}
