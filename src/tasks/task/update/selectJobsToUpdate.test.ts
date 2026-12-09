import { describe, it, expect } from "vitest";

import { JobState, type JobsDocument } from "../../../types/index.js";
import { selectJobsToUpdate } from "./selectJobsToUpdate.js";

const job = (address: string, state: JobState, revision: number) => ({ job: address, state, revision }) as JobsDocument;

describe("selectJobsToUpdate", () => {
  it("selects the running jobs on any revision but the active one", () => {
    const jobs = [
      job("old-running", JobState.RUNNING, 1),
      job("older-running", JobState.RUNNING, 0),
      job("current", JobState.RUNNING, 2),
      job("old-queued", JobState.QUEUED, 1),
    ];

    expect(selectJobsToUpdate(jobs, 2).map(({ job }) => job)).toEqual(["old-running", "older-running"]);
  });
});
