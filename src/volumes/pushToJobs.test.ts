import { EventEmitter } from "node:events";

import { describe, it, expect, vi, beforeEach } from "vitest";

const createdWorkers: Array<EventEmitter & { terminate: ReturnType<typeof vi.fn> }> = [];

vi.mock("../worker/Worker.js", () => ({
  VaultWorker: vi.fn(function () {
    const worker = Object.assign(new EventEmitter(), { terminate: vi.fn(async () => 0) });
    createdWorkers.push(worker);
    return worker;
  }),
}));

import { pushVolumesToJobs } from "./pushToJobs.js";

describe("pushVolumesToJobs", () => {
  beforeEach(() => {
    createdWorkers.length = 0;
  });

  it("rejects cleanly if the worker exits before sending a message", async () => {
    const promise = pushVolumesToJobs({
      vault: "k",
      operation: "unmount",
      name: "datasets",
      jobs: [{ job: "job-1", node: "node-1" }],
    });

    createdWorkers[0].emit("exit", 1);

    await expect(promise).rejects.toThrow("Volume worker exited unexpectedly with code 1");
  });

  it("terminates the worker and returns null when aborted", async () => {
    const controller = new AbortController();
    const promise = pushVolumesToJobs(
      {
        vault: "k",
        operation: "unmount",
        name: "datasets",
        jobs: [{ job: "job-1", node: "node-1" }],
      },
      controller.signal
    );

    controller.abort();

    await expect(promise).resolves.toBeNull();
    expect(createdWorkers[0].terminate).toHaveBeenCalledOnce();
  });
});
