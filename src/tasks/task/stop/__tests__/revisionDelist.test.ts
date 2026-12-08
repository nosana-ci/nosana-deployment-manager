import { describe, it, expect, vi, beforeEach } from "vitest";
import { ObjectId, type Db } from "mongodb";

import { JobState, TaskType, type OutstandingTasksDocument } from "../../../../types/index.js";

const scheduleTask = vi.fn();
const tasksFind = vi.fn();
const jobsFind = vi.fn();

vi.mock("../../../scheduleTask.js", () => ({ scheduleTask: (...a: unknown[]) => scheduleTask(...a) }));
vi.mock("../../../../repositories/index.js", () => ({
  getRepository: (name: string) => ({
    collection: {
      find: (...a: unknown[]) => ({ toArray: async () => (name === "tasks" ? tasksFind(...a) : jobsFind(...a)) }),
    },
  }),
}));

import { countRevisionStragglers, planRevisionDelist, revisionChangeOf } from "../revisionDelist.js";

const db = {} as Db;
const revisionChange = { confidential: false, active_revision: 2 };

const queued = (job: string, revision: number) => ({ job, revision, state: JobState.QUEUED, time_start: 0, updated_at: new Date(0) });
const running = (job: string, revision: number) => ({ job, revision, state: JobState.RUNNING, time_start: 1_700_000_000, updated_at: new Date(0) });

function makeTask(jobs: unknown[]): OutstandingTasksDocument {
  return {
    _id: new ObjectId(),
    deploymentId: "dep-1",
    jobs,
    deployment: { status: "RUNNING" },
  } as unknown as OutstandingTasksDocument;
}

beforeEach(() => {
  scheduleTask.mockReset().mockResolvedValue(true);
  tasksFind.mockReset().mockResolvedValue([]);
  jobsFind.mockReset().mockResolvedValue([]);
});

describe("planRevisionDelist", () => {
  it("delists the never-started jobs of older revisions, and lists exactly that many replacements first", async () => {
    const task = makeTask([queued("q-1", 1), queued("q-2", 1), running("r-1", 1), queued("new", 2)]);

    const targets = await planRevisionDelist(db, task, revisionChange);

    expect(targets.sort()).toEqual(["q-1", "q-2"]);
    expect(scheduleTask).toHaveBeenCalledExactlyOnceWith(db, TaskType.LIST, "dep-1", "RUNNING", expect.any(Date), {
      limit: 2,
      reason: "revision",
      handoff_of: task._id,
    });
  });

  it("lists nothing when there is nothing to delist", async () => {
    const targets = await planRevisionDelist(db, makeTask([running("r-1", 1)]), revisionChange);

    expect(targets).toEqual([]);
    expect(scheduleTask).not.toHaveBeenCalled();
  });

  it("leaves a job an earlier change's STOP already delists to it, so it is relisted once", async () => {
    tasksFind.mockResolvedValue([{ stop_targets: ["q-1"] }]);
    const task = makeTask([queued("q-1", 0), queued("q-2", 1)]);

    const targets = await planRevisionDelist(db, task, revisionChange);

    expect(targets).toEqual(["q-2"]);
    expect(tasksFind).toHaveBeenCalledWith(
      { deploymentId: "dep-1", task: TaskType.STOP, reason: "revision", _id: { $ne: task._id }, stop_targets: { $exists: true } },
      { projection: { stop_targets: 1 } }
    );
    expect(scheduleTask).toHaveBeenCalledWith(db, TaskType.LIST, "dep-1", "RUNNING", expect.any(Date), expect.objectContaining({ limit: 1 }));
  });
});

describe("revisionChangeOf", () => {
  it("reads a STOP carrying a revision as that change's delist, on the deployment's confidentiality", () => {
    const task = { active_revision: 2, deployment: { confidential: true } } as unknown as OutstandingTasksDocument;

    expect(revisionChangeOf(task)).toEqual({ confidential: true, active_revision: 2 });
  });

  it("reads a STOP without one as no revision change", () => {
    expect(revisionChangeOf({ deployment: { confidential: false } } as unknown as OutstandingTasksDocument)).toBeUndefined();
  });
});

describe("countRevisionStragglers", () => {
  it("counts the jobs to delist that no STOP has taken, outside this STOP's own targets", async () => {
    jobsFind.mockResolvedValue([queued("late", 1), queued("taken", 1), running("r-1", 1), queued("new", 2)]);
    tasksFind.mockResolvedValue([{ stop_targets: ["taken"] }]);

    const count = await countRevisionStragglers(makeTask([]), revisionChange, ["q-1"]);

    expect(count).toBe(1);
    expect(jobsFind).toHaveBeenCalledWith(
      { deployment: "dep-1", state: { $in: [JobState.QUEUED, JobState.RUNNING] }, job: { $nin: ["q-1"] } },
      { projection: { job: 1, revision: 1, time_start: 1 } }
    );
  });
});
