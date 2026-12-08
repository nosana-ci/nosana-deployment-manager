import { describe, it, expect, vi, beforeEach } from "vitest";

const state = vi.hoisted(() => ({
  // Single stable object: the mocked worker_threads module hands this exact
  // reference to the worker, so tests mutate it in place between runs.
  workerData: {} as Record<string, unknown>,
  postMessage: vi.fn(),
  setDefinition: vi.fn(),
  prepareFails: false,
}));

vi.mock("worker_threads", () => ({
  workerData: state.workerData,
  parentPort: { postMessage: state.postMessage },
}));

vi.mock("../../../worker/Worker.js", () => ({
  prepareWorker: vi.fn(async (data: Record<string, unknown>) => {
    if (state.prepareFails) throw new Error("vault locked");
    return {
      ...data,
      kit: { api: { jobs: { get: async (job: string) => ({ setDefinition: (...a: unknown[]) => state.setDefinition(job, ...a) }) } } },
    };
  }),
  workerErrorFormatter: (error: unknown) => (error instanceof Error ? error.message : String(error)),
}));

const definition = { version: "0.1", type: "container", ops: [] };

/** An error as the kit raises one for a response from the node. */
const httpError = (statusCode: number) => Object.assign(new Error(`Failed to set job definition: ${statusCode}`), { statusCode });

async function runWorker(jobs: string[]): Promise<unknown> {
  for (const key of Object.keys(state.workerData)) delete state.workerData[key];
  Object.assign(state.workerData, { vault: "encrypted-vault-key", definition, jobs });
  vi.resetModules();
  await import("./worker.js");
  return state.postMessage.mock.calls.at(-1)?.[0];
}

beforeEach(() => {
  state.postMessage.mockClear();
  state.setDefinition.mockReset().mockResolvedValue(undefined);
  state.prepareFails = false;
});

describe("UPDATE worker", () => {
  it("sends each job's node the definition, under a request timeout", async () => {
    const message = await runWorker(["job-1", "job-2"]);

    expect(state.setDefinition).toHaveBeenCalledWith("job-1", definition, { signal: expect.any(AbortSignal) });
    expect(state.setDefinition).toHaveBeenCalledWith("job-2", definition, { signal: expect.any(AbortSignal) });
    expect(message).toEqual({
      event: "PUSHED",
      pushes: [
        { job: "job-1", outcome: "UPDATED" },
        { job: "job-2", outcome: "UPDATED" },
      ],
    });
  });

  it("reports each node on its own: a 404 means the node no longer runs the job, anything else failed", async () => {
    state.setDefinition.mockImplementation(async (job: string) => {
      if (job === "gone") throw httpError(404);
      if (job === "busy") throw httpError(409);
      if (job === "unreachable") throw new Error("fetch failed");
    });

    const message = await runWorker(["ok", "gone", "busy", "unreachable"]);

    expect(message).toEqual({
      event: "PUSHED",
      pushes: [
        { job: "ok", outcome: "UPDATED" },
        { job: "gone", outcome: "GONE" },
        { job: "busy", outcome: "FAILED", error: "Failed to set job definition: 409" },
        { job: "unreachable", outcome: "FAILED", error: "fetch failed" },
      ],
    });
  });

  it("reports an ERROR when it cannot start", async () => {
    state.prepareFails = true;

    expect(await runWorker(["job-1"])).toEqual({ event: "ERROR", error: "vault locked" });
  });
});
