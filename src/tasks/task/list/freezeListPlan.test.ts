import { describe, it, expect, vi, beforeEach } from "vitest";
import { ObjectId } from "mongodb";

import { DeploymentStrategy } from "../../../types/index.js";
import type { OutstandingTasksDocument, TasksCollection } from "../../../types/index.js";

const resolveListDefinitionHash = vi.fn((_deployment: unknown, _revisions: unknown, revision: number) => `QmRev${revision}`);
vi.mock("./resolveDefinitionHash.js", () => ({
  resolveListDefinitionHash: (...a: [unknown, unknown, number]) => resolveListDefinitionHash(...a),
}));

import { freezeListPlan } from "./freezeListPlan.js";

const updateOne = vi.fn();
const tasks = { updateOne: (...a: unknown[]) => updateOne(...a) } as unknown as TasksCollection;

type TaskOverrides = Partial<Pick<OutstandingTasksDocument, "limit" | "active_revision" | "target_count" | "ipfs_definition_hash">> & {
  strategy?: string;
  replicas?: number;
  jobs?: { revision: number }[];
};

function makeTask(over: TaskOverrides = {}) {
  const { strategy = DeploymentStrategy.SIMPLE, replicas = 3, ...task } = over;
  return {
    _id: new ObjectId(),
    jobs: [],
    revisions: [],
    deployment: { strategy, replicas, active_revision: 2, confidential: false },
    ...task,
  } as unknown as OutstandingTasksDocument;
}

beforeEach(() => {
  updateOne.mockReset().mockResolvedValue({ acknowledged: true });
  resolveListDefinitionHash.mockClear();
});

describe("freezeListPlan", () => {
  it("fixes the active revision, the target and that revision's hash in one write on the first attempt", async () => {
    const task = makeTask();

    const planned = await freezeListPlan(tasks, task);

    const plan = { active_revision: 2, target_count: 3, ipfs_definition_hash: "QmRev2" };
    expect(updateOne).toHaveBeenCalledExactlyOnceWith({ _id: task._id }, { $set: plan });
    expect(planned).toMatchObject(plan);
  });

  it("keeps a fixed plan on reclaim, without resolving or writing anything", async () => {
    // The deployment has since moved to revision 2 and 20 replicas.
    const task = makeTask({ active_revision: 1, target_count: 5, ipfs_definition_hash: "QmRev1", replicas: 20 });

    const planned = await freezeListPlan(tasks, task);

    expect(planned).toMatchObject({ active_revision: 1, target_count: 5, ipfs_definition_hash: "QmRev1" });
    expect(resolveListDefinitionHash).not.toHaveBeenCalled();
    expect(updateOne).not.toHaveBeenCalled();
  });

  it("fixes a revision afresh after a revision change cleared it, keeping the target", async () => {
    const task = makeTask({ target_count: 5 });

    const planned = await freezeListPlan(tasks, task);

    expect(resolveListDefinitionHash).toHaveBeenCalledWith(task.deployment, task.revisions, 2);
    expect(planned).toMatchObject({ active_revision: 2, target_count: 5, ipfs_definition_hash: "QmRev2" });
  });

  it.each([
    [DeploymentStrategy.SIMPLE, 1],
    [DeploymentStrategy["SIMPLE-EXTEND"], 1],
    [DeploymentStrategy.INFINITE, 1],
    // Each cron firing posts a full set.
    [DeploymentStrategy.SCHEDULED, 3],
  ])("%s: brings the deployment up to replicas, counting every active job whatever its revision", async (strategy, target) => {
    const jobs = [{ revision: 1 }, { revision: 2 }];
    const task = makeTask({ strategy, jobs });

    const planned = await freezeListPlan(tasks, task);

    expect(planned.target_count).toBe(target);
  });

  it("an explicit limit is the target as given", async () => {
    const task = makeTask({ limit: 1, jobs: [{ revision: 1 }] });

    const planned = await freezeListPlan(tasks, task);

    expect(planned.target_count).toBe(1);
  });
});
