import { parentPort, workerData } from "worker_threads";

import { isNosanaApiError } from "@nosana/kit";

import { prepareWorker, workerErrorFormatter } from "../../../worker/Worker.js";

import type { JobDefinition } from "@nosana/kit";

export type UpdateWorkerData = {
  vault: string;
  definition: JobDefinition;
  jobs: string[];
};

/**
 * What a job's node made of its new definition: it runs it (`UPDATED`), it no
 * longer runs the job (`GONE`, a 404, so there is nothing to update), or it
 * did not take it (`FAILED`: busy, unreachable or refused).
 */
export type JobDefinitionPush =
  | { job: string; outcome: "UPDATED" | "GONE" }
  | { job: string; outcome: "FAILED"; error: string };

export type UpdateWorkerMessage =
  | { event: "PUSHED"; pushes: JobDefinitionPush[] }
  | { event: "ERROR"; error: string };

/** Per-request budget, so one unreachable node cannot hold up the rest. */
const NODE_REQUEST_TIMEOUT_MS = 10_000;
const NOT_FOUND = 404;

/**
 * Sends a running job's node its new definition, which the node runs in place
 * of the current one. `jobs.get` finds the job's node and signs as the job
 * owner (an API-key vault through the client manager's signing service), which
 * is why this runs in a worker: that is where the vault key is decrypted. Each
 * job is reported on its own, so one node's failure leaves the others updated.
 */
try {
  const { kit, definition, jobs } = await prepareWorker<UpdateWorkerData>(workerData);

  const pushes = await Promise.all(
    jobs.map(async (job): Promise<JobDefinitionPush> => {
      try {
        const nodeJob = await kit.api.jobs.get(job);
        await nodeJob.setDefinition(definition, { signal: AbortSignal.timeout(NODE_REQUEST_TIMEOUT_MS) });
        return { job, outcome: "UPDATED" };
      } catch (error) {
        if (isNosanaApiError(error) && error.statusCode === NOT_FOUND) return { job, outcome: "GONE" };
        return { job, outcome: "FAILED", error: workerErrorFormatter(error) };
      }
    })
  );

  parentPort!.postMessage({ event: "PUSHED", pushes } satisfies UpdateWorkerMessage);
} catch (error) {
  parentPort!.postMessage({ event: "ERROR", error: workerErrorFormatter(error) } satisfies UpdateWorkerMessage);
}
