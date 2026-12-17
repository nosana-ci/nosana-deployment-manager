import type { JobDefinition, S3VolumeDefinition } from "@nosana/kit";

import { JobState, type Collections, type VolumeOpTarget } from "../types/index.js";
import type { JobVolumeResultReply } from "../router/schema/components/volume.schema.js";
import { workerErrorFormatter } from "../worker/Worker.js";
import { pushVolumesToJobs } from "./pushToJobs.js";
import { collectEligibleOpIds, resolveHotMountOps } from "./resolveOps.js";
import { validateVolumeOpTargets } from "./validate.js";
import type { JobTargetWithPayload, JobVolumeResult } from "./worker.js";

export type RunningJobRecord = {
  job: string;
  node: string;
  revision?: number;
};

export async function findDeploymentVaultKey(
  db: Pick<Collections, "vaults">,
  vault: string,
  owner: string
): Promise<string | null> {
  const doc = await db.vaults.findOne({ vault, owner });
  return doc?.vault_key ?? null;
}

export async function loadActiveRevisionDefinition(
  db: Pick<Collections, "revisions">,
  deployment: string,
  activeRevision: number
): Promise<JobDefinition | undefined> {
  const revision = await db.revisions.findOne(
    { deployment, revision: activeRevision },
    { projection: { job_definition: 1 } }
  );
  return revision?.job_definition;
}

export async function loadRunningJobsWithNode(
  db: Pick<Collections, "jobs">,
  deployment: string
): Promise<RunningJobRecord[]> {
  const running = await db.jobs
    .find(
      { deployment, state: JobState.RUNNING, node: { $ne: null } },
      { projection: { job: 1, node: 1, revision: 1 } }
    )
    .toArray();
  return running.map(({ job, node, revision }) => ({ job, node: node!, revision }));
}

export function validateOpsAgainstDefinition(
  ops: readonly VolumeOpTarget[] | undefined,
  volumeName: string,
  definition: JobDefinition | undefined
): string | null {
  if (ops === undefined) return null;
  const context = definition ? collectEligibleOpIds(definition) : undefined;
  return validateVolumeOpTargets(ops, volumeName, context);
}

/**
 * Resolves hot-mount op targets per running job against each job's own revision
 * and pushes `mount` or `swap` through the volume worker. Never throws after DB
 * persistence: a worker failure is surfaced as per-job `failed` outcomes.
 */
export async function pushMountOrSwapToRunningJobs(params: {
  db: Pick<Collections, "jobs" | "revisions">;
  deploymentId: string;
  activeRevision: number;
  activeDefinition?: JobDefinition;
  vaultKey: string;
  operation: "mount" | "swap";
  name: string;
  volume: S3VolumeDefinition;
  ops?: readonly VolumeOpTarget[];
}): Promise<JobVolumeResultReply[]> {
  const running = await loadRunningJobsWithNode(params.db, params.deploymentId);
  if (running.length === 0) return [];

  const definitionsByRevision = await loadDefinitionsByRevision(
    params.db,
    params.deploymentId,
    running,
    params.activeRevision,
    params.activeDefinition
  );

  const targets: JobTargetWithPayload[] = [];
  for (const { job, node, revision } of running) {
    const def = (revision !== undefined ? definitionsByRevision.get(revision) : undefined) ?? params.activeDefinition;
    const resolvedOps = resolveHotMountOps(params.name, params.ops, def);
    if (resolvedOps.length === 0) continue;
    targets.push({ job, node, payload: { name: params.name, volume: params.volume, ops: resolvedOps } });
  }
  if (targets.length === 0) return [];

  try {
    const raw =
      (await pushVolumesToJobs({
        vault: params.vaultKey,
        operation: params.operation,
        jobs: targets,
      })) ?? [];
    return toPublicJobVolumeResults(raw);
  } catch (error) {
    const message = workerErrorFormatter(error);
    return targets.map(({ job, node }) => ({ job, node, status: "failed", error: message }));
  }
}

/** Pushes an unmount operation to every running job, catching worker errors per job. */
export async function pushUnmountToRunningJobs(params: {
  db: Pick<Collections, "jobs">;
  deploymentId: string;
  vaultKey: string;
  name: string;
}): Promise<JobVolumeResultReply[]> {
  const running = await loadRunningJobsWithNode(params.db, params.deploymentId);
  if (running.length === 0) return [];

  const jobs = running.map(({ job, node }) => ({ job, node }));
  try {
    const raw =
      (await pushVolumesToJobs({
        vault: params.vaultKey,
        operation: "unmount",
        name: params.name,
        jobs,
      })) ?? [];
    return toPublicJobVolumeResults(raw);
  } catch (error) {
    const message = workerErrorFormatter(error);
    return jobs.map(({ job, node }) => ({ job, node, status: "failed", error: message }));
  }
}

export async function recordVolumeEvent(
  db: Pick<Collections, "events">,
  deploymentId: string,
  type: "VOLUME_ATTACHED" | "VOLUME_UPDATED" | "VOLUME_DETACHED",
  message: string,
  createdAt: Date
): Promise<void> {
  await db.events.insertOne({
    deploymentId,
    category: "Deployment",
    type,
    message,
    created_at: createdAt,
  });
}

/** Projects worker results into public API replies (omits internal `retryable` flag). */
export function toPublicJobVolumeResults(results: readonly JobVolumeResult[]): JobVolumeResultReply[] {
  return results.map(({ job, node, status, mounted, flushed, flushError, error }) => ({
    job,
    node,
    status,
    ...(mounted !== undefined && { mounted }),
    ...(flushed !== undefined && { flushed }),
    ...(flushError !== undefined && { flushError }),
    ...(error !== undefined && { error }),
  }));
}

async function loadDefinitionsByRevision(
  db: Pick<Collections, "revisions">,
  deployment: string,
  running: readonly RunningJobRecord[],
  activeRevision: number,
  activeDefinition: JobDefinition | undefined
): Promise<Map<number, JobDefinition>> {
  const map = new Map<number, JobDefinition>();
  if (activeDefinition) map.set(activeRevision, activeDefinition);

  const missingRevisions = [
    ...new Set(
      running
        .map((r) => r.revision)
        .filter((rev): rev is number => rev !== undefined && !map.has(rev))
    ),
  ];
  if (missingRevisions.length === 0) return map;

  const docs = await db.revisions
    .find(
      { deployment, revision: { $in: missingRevisions } },
      { projection: { revision: 1, job_definition: 1 } }
    )
    .toArray();
  for (const doc of docs) {
    map.set(doc.revision, doc.job_definition);
  }
  return map;
}
