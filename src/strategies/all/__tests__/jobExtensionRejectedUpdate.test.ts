import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Db } from "mongodb";

import {
  DeploymentStatus,
  DeploymentStrategy,
  JobState,
  JobsDocumentFields,
  type JobsDocument,
} from "../../../types/index.js";
import { OnEvent } from "../../../client/listener/types.js";

const findDeployment = vi.fn();
const jobsGet = vi.fn();
const handleExtensionRejected = vi.fn();

vi.mock("@nosana/kit", () => ({
  address: (a: string) => a,
  JobState: { QUEUED: 0, RUNNING: 1, COMPLETED: 2, STOPPED: 3 },
}));
vi.mock("../../../kit/index.js", () => ({
  getKit: () => ({ jobs: { get: (...a: unknown[]) => jobsGet(...a) } }),
}));
vi.mock("../../utils/shared.js", () => ({
  findDeployment: (...a: unknown[]) => findDeployment(...a),
}));
vi.mock("../../../tasks/task/extend/rejection/handleExtensionRejected.js", () => ({
  handleExtensionRejected: (...a: unknown[]) => handleExtensionRejected(...a),
}));

import { jobExtensionRejectedUpdate } from "../jobExtensionRejectedUpdate.js";

const [eventType, handler, options] = jobExtensionRejectedUpdate;
const db = {} as Db;
const rejectedJob = {
  deployment: "dep-1",
  job: "job-1",
  revision: 2,
  state: JobState.RUNNING,
  extension_rejected: true,
} as JobsDocument;

function infiniteDeployment(timeout: number | undefined) {
  return {
    id: "dep-1",
    status: DeploymentStatus.RUNNING,
    strategy: DeploymentStrategy.INFINITE,
    timeout,
    active_revision: 2,
  };
}

function onchainJob(timeoutSeconds: number) {
  return { state: 1, market: "market-1", timeStart: 1_700_000_000, timeout: timeoutSeconds, extensionRejected: true };
}

beforeEach(() => {
  findDeployment.mockReset();
  jobsGet.mockReset().mockResolvedValue(onchainJob(3600));
  handleExtensionRejected.mockReset().mockResolvedValue(undefined);
});

describe("jobExtensionRejectedUpdate", () => {
  it("listens to EXTENSION_REJECTED updates on RUNNING jobs", () => {
    expect(eventType).toBe(OnEvent.UPDATE);
    expect(options?.fields).toEqual([JobsDocumentFields.EXTENSION_REJECTED]);
    expect(options?.filters).toEqual({
      extension_rejected: { $eq: true },
      state: { $eq: JobState.RUNNING },
    });
  });

  it("delegates when deployment timeout is omitted (extend-forever mode)", async () => {
    const deployment = infiniteDeployment(undefined);
    findDeployment.mockResolvedValue(deployment);

    await handler(rejectedJob, db);

    expect(handleExtensionRejected).toHaveBeenCalledWith(db, deployment, "job-1");
  });

  it("delegates when a finite-timeout job is still short of its target, whatever its EXTEND task is doing", async () => {
    const deployment = infiniteDeployment(180);
    findDeployment.mockResolvedValue(deployment);

    await handler(rejectedJob, db);

    expect(handleExtensionRejected).toHaveBeenCalledWith(db, deployment, "job-1");
  });

  it("skips a job whose on-chain timeout already covers the deployment's (paid for its full lifetime)", async () => {
    findDeployment.mockResolvedValue(infiniteDeployment(60));

    await handler(rejectedJob, db);

    expect(handleExtensionRejected).not.toHaveBeenCalled();
  });

  it("delegates when the job's chain state cannot be read", async () => {
    const deployment = infiniteDeployment(60);
    findDeployment.mockResolvedValue(deployment);
    jobsGet.mockRejectedValueOnce(new Error("rpc down"));

    await handler(rejectedJob, db);

    expect(handleExtensionRejected).toHaveBeenCalledWith(db, deployment, "job-1");
  });
});
