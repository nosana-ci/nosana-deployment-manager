import { EventEmitter } from "node:events";

import type { SimulatedChain } from "./simulatedChain.js";
import type { WorkerData, WorkerMessage } from "../../../src/types/index.js";
import type { JobDefinitionPush, UpdateWorkerData, UpdateWorkerMessage } from "../../../src/tasks/task/update/worker.js";

export type VaultKind = "self-custody" | "api-key";

/**
 * Builds the stand-in for a task's worker thread. An UPDATE worker sends each
 * job's node the new definition and reports every push; a STOP worker is
 * simulated only with nothing to stop. A LIST or EXTEND signer applies the
 * operation to the simulated chain and reports back the way each vault type
 * surfaces an outcome to the deployment manager:
 *   - landed: CONFIRMED with the job and a signature, for both vault types.
 *   - rejected by the program, self-custody: ERROR carrying the simulation's
 *     reason, as `sendUnit` reports a failed preflight.
 *   - rejected by the program, API key: RETRY with no reason. The
 *     client-manager marks the dead transaction expired, and once the worker's
 *     epoch walk is spent it can only ask for a reclaim.
 */
export function createFakeSignerWorker(chain: SimulatedChain, vault: VaultKind) {
  let signatures = 0;
  const signature = () => `sig-${++signatures}`;

  const signerMessages = (path: string, data: WorkerData): WorkerMessage[] => {
    if (path.includes("/stop/")) return stopMessages(data);
    const messages = path.includes("/extend/")
      ? extendMessages(chain, data, signature)
      : listMessages(chain, data, vault, signature);
    return [...messages, { event: "DONE" }];
  };

  return (path: string, options: { workerData: WorkerData | UpdateWorkerData }) => {
    const worker = new EventEmitter() as EventEmitter & { terminate: () => Promise<number> };
    worker.terminate = async () => 0;

    const messages = path.includes("/update/")
      ? [updateMessage(chain, options.workerData as UpdateWorkerData)]
      : signerMessages(path, options.workerData as WorkerData);
    // The runner subscribes right after building the worker; deliver once it has.
    setImmediate(() => messages.forEach((m) => worker.emit("message", m)));
    return worker;
  };
}

function updateMessage(chain: SimulatedChain, data: UpdateWorkerData): UpdateWorkerMessage {
  const { args } = data.definition.ops[0];
  if (!("image" in args)) throw new Error("fakeSignerWorker: only a container definition is simulated");
  const image = args.image;
  const pushes = data.jobs.map((job): JobDefinitionPush => {
    try {
      chain.setDefinition(job, image);
      return { job, outcome: "UPDATED" };
    } catch (error) {
      return { job, outcome: "FAILED", error: (error as Error).message };
    }
  });
  return { event: "PUSHED", pushes };
}

function stopMessages(data: WorkerData): WorkerMessage[] {
  if (data.stopTargets?.length) throw new Error("fakeSignerWorker: only a STOP with nothing to stop is simulated");
  return [{ event: "DONE" }];
}

function extendMessages(chain: SimulatedChain, data: WorkerData, signature: () => string): WorkerMessage[] {
  const job = data.task.job!;
  const unit = data.startUnit ?? 0;
  try {
    // The kit asks for the job's current timeout plus the parent's clamped delta.
    chain.extend(job, chain.job(job).timeout + data.timeoutSeconds!);
    return [{ event: "CONFIRMED", unit, job, tx: signature() }];
  } catch (error) {
    return [{ event: "ERROR", unit, error: (error as Error).message }];
  }
}

function listMessages(
  chain: SimulatedChain,
  data: WorkerData,
  vault: VaultKind,
  signature: () => string
): WorkerMessage[] {
  if (data.nodes) throw new Error("fakeSignerWorker: only market-queue LISTs are simulated");
  const market = data.task.deployment.market!;
  const messages: WorkerMessage[] = [];
  for (let unit = data.startUnit ?? 0; unit < (data.startUnit ?? 0) + (data.count ?? 0); unit++) {
    try {
      messages.push({ event: "CONFIRMED", unit, job: chain.list(market, data.timeoutSeconds!), tx: signature() });
    } catch (error) {
      messages.push(
        vault === "api-key" ? { event: "RETRY" } : { event: "ERROR", unit, error: (error as Error).message }
      );
      break;
    }
  }
  return messages;
}
