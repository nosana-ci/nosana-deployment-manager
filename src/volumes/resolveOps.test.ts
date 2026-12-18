import { describe, it, expect } from "vitest";
import type { JobDefinition } from "@nosana/kit";

import {
  collectContainerOpIds,
  countMountedVolumes,
  resolveRunningJobVolumeOps,
  resolveVolumeOps,
} from "./resolveOps.js";

const DEFINITION = {
  version: "0.1",
  ops: [
    {
      type: "container/run",
      id: "op-a",
      args: { image: "img", volumes: [{ name: "shared-s3", dest: "/data" }] },
    },
    { type: "container/run", id: "op-b", args: { image: "img" } },
    { type: "container/create-volume", id: "legacy", args: { name: "v" } },
  ],
} as unknown as JobDefinition;

describe("resolveVolumeOps", () => {
  it("collects only container/run operations", () => {
    expect([...collectContainerOpIds(DEFINITION)]).toEqual(["op-a", "op-b"]);
  });

  it("mounts a volume attached without ops nowhere beyond the definition's own mounts", () => {
    expect(resolveVolumeOps(undefined, DEFINITION)).toEqual([]);
  });

  it("keeps exactly the explicit ops that name an operation", () => {
    expect(
      resolveVolumeOps(
        [
          { id: "op-b", target: "/home/datasets", readonly: true },
          { id: "op-a", target: "/srv/datasets" },
          { id: "gone", target: "/data" },
        ],
        DEFINITION
      )
    ).toEqual([
      { id: "op-b", target: "/home/datasets", readonly: true },
      { id: "op-a", target: "/srv/datasets", readonly: false },
    ]);
  });

  it("counts the volumes a job mounts, its definition's own included", () => {
    const entries = [{ name: "shared-s3" }, { name: "other-s3" }, { name: "unplaced", ops: [{ id: "gone", target: "/data" }] }];
    expect(countMountedVolumes(entries, DEFINITION)).toBe(1);
  });

  it("remounts a running job's volume where its definition mounts it and where its ops say", () => {
    expect(
      resolveRunningJobVolumeOps("shared-s3", [{ id: "op-b", target: "/srv/shared" }], DEFINITION)
    ).toEqual([
      { id: "op-a", target: "/data", readonly: false },
      { id: "op-b", target: "/srv/shared", readonly: false },
    ]);
  });
});
