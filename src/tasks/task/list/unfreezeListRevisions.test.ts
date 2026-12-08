import { describe, it, expect, vi } from "vitest";

import { TaskStatus, TaskType } from "../../../types/index.js";

const updateMany = vi.fn();
vi.mock("../../../repositories/index.js", () => ({
  getRepository: () => ({ collection: { updateMany: (...a: unknown[]) => updateMany(...a) } }),
}));

import { LIST_IN_FLIGHT } from "../../queue/wanted/index.js";
import { unfreezeListRevisions } from "./unfreezeListRevisions.js";

describe("unfreezeListRevisions", () => {
  it("clears the revision and hash of the pending LISTs that fixed another revision and sent nothing, keeping their target", async () => {
    await unfreezeListRevisions("dep-1", 3);

    expect(updateMany).toHaveBeenCalledExactlyOnceWith(
      {
        deploymentId: "dep-1",
        task: TaskType.LIST,
        status: TaskStatus.PENDING,
        active_revision: { $exists: true, $ne: 3 },
        $nor: LIST_IN_FLIGHT,
      },
      { $unset: { active_revision: "", ipfs_definition_hash: "" } }
    );
  });
});
