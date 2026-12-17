import { VaultWorker } from "../worker/Worker.js";

import type {
  JobVolumeResult,
  VolumesWorkerData,
  VolumesWorkerMessage,
} from "./worker.js";

/**
 * Runs a volume hot-mount/unmount/swap/sync fan-out in a `VaultWorker` (where
 * the vault key is decrypted to sign per-job auth headers). Returns `null` when
 * aborted before completion, and rejects cleanly if the worker exits without
 * delivering a message.
 */
export function pushVolumesToJobs(
  data: VolumesWorkerData,
  signal?: AbortSignal
): Promise<JobVolumeResult[] | null> {
  if (data.jobs.length === 0) return Promise.resolve([]);

  return new Promise((resolve, reject) => {
    const worker = new VaultWorker<VolumesWorkerData>("../volumes/worker.js", {
      workerData: data,
    });
    let settled = false;

    const finish = (cb: () => void) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      cb();
    };

    const onAbort = () => {
      finish(() => {
        void worker.terminate();
        resolve(null);
      });
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    worker.on("message", (message: VolumesWorkerMessage) => {
      finish(() => {
        if (message.event === "PUSHED") resolve(message.results);
        else if (message.event === "ERROR") reject(new Error(message.error));
        else reject(new Error("Unknown event from volume worker"));
      });
    });
    worker.on("error", (error) => finish(() => reject(error)));
    worker.on("exit", (code) => {
      finish(() => reject(new Error(`Volume worker exited unexpectedly with code ${code}`)));
    });
  });
}
