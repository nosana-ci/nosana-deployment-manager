import { describe, it, expect } from "vitest";
import type { JobDefinition } from "@nosana/kit";

import { collectContainerOpIds, countMountedVolumes, resolveVolumeOps } from "./resolveOps.js";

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

  it("mounts a volume into every container/run op at its default target", () => {
    expect(resolveVolumeOps("other-s3", undefined, DEFINITION)).toEqual([
      { id: "op-a", target: "/mnt/nosana/volumes/other-s3", readonly: false },
      { id: "op-b", target: "/mnt/nosana/volumes/other-s3", readonly: false },
    ]);
  });

  it("leaves a volume the definition mounts itself to the definition", () => {
    expect(resolveVolumeOps("shared-s3", undefined, DEFINITION)).toEqual([]);
  });

  it("keeps explicit ops that name an operation, filling the defaults", () => {
    expect(
      resolveVolumeOps(
        "datasets",
        [{ id: "op-b", target: "/home/datasets", readonly: true }, { id: "op-a" }, { id: "gone" }],
        DEFINITION
      )
    ).toEqual([
      { id: "op-b", target: "/home/datasets", readonly: true },
      { id: "op-a", target: "/mnt/nosana/volumes/datasets", readonly: false },
    ]);
  });

  it("counts the volumes a job mounts, its definition's own included", () => {
    const entries = [{ name: "shared-s3" }, { name: "other-s3" }, { name: "unplaced", ops: [{ id: "gone" }] }];
    expect(countMountedVolumes(entries, DEFINITION)).toBe(2);
  });
});
