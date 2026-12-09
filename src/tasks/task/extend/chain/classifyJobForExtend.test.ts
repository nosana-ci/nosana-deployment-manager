import { describe, it, expect, vi } from "vitest";

import { DeploymentStrategy } from "../../../../types/index.js";

vi.mock("@nosana/kit", () => ({
  JobState: { QUEUED: 0, RUNNING: 1, COMPLETED: 2, STOPPED: 3 },
}));

import { classifyJobForExtend } from "./classifyJobForExtend.js";

const simple = { strategy: DeploymentStrategy.SIMPLE, timeout: 120 } as const;
const job = (over: Record<string, unknown> = {}) => ({
  state: 1,
  timeout: 3600,
  extensionRejected: false,
  ...over,
});

describe("classifyJobForExtend", () => {
  it("classifies each stage of a job's EXTEND chain", () => {
    expect(classifyJobForExtend(simple, job({ state: 2 }))).toBe("settled");
    expect(classifyJobForExtend(simple, job({ state: 3 }))).toBe("settled");
    expect(classifyJobForExtend(simple, job({ timeout: 7200 }))).toBe("target_met");
    expect(classifyJobForExtend(simple, job({ extensionRejected: true }))).toBe("rejected");
    expect(classifyJobForExtend(simple, job({ state: 0 }))).toBe("queued");
    expect(classifyJobForExtend(simple, job())).toBe("extendable");
  });

  it("does not count a rejection once the job's timeout already covers the target", () => {
    expect(classifyJobForExtend(simple, job({ timeout: 7200, extensionRejected: true }))).toBe("target_met");
  });
});
