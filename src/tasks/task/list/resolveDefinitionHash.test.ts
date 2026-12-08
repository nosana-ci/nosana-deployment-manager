import { describe, it, expect, vi } from "vitest";

import type { OutstandingTasksDocument } from "../../../types/index.js";

vi.mock("../../../config/index.js", () => ({ getConfig: () => ({ confidential_ipfs_pin: "QmConfidential" }) }));

import { resolveListDefinitionHash } from "./resolveDefinitionHash.js";

const revisions = [
  { revision: 1, ipfs_definition_hash: "QmRev1" },
  { revision: 2, ipfs_definition_hash: "QmRev2" },
] as unknown as OutstandingTasksDocument["revisions"];

describe("resolveListDefinitionHash", () => {
  it("uses the confidential placeholder pin for confidential deployments", () => {
    expect(resolveListDefinitionHash({ confidential: true }, revisions, 2)).toBe("QmConfidential");
  });

  it("uses the pin of the revision listed (which already embeds any SSH keys), never another one's", () => {
    expect(resolveListDefinitionHash({ confidential: false }, revisions, 1)).toBe("QmRev1");
    expect(resolveListDefinitionHash({ confidential: false }, revisions, 2)).toBe("QmRev2");
  });

  it("fails when the revision is missing", () => {
    expect(() => resolveListDefinitionHash({ confidential: false }, revisions, 9)).toThrow("Revision 9 not found");
  });
});
