import { describe, it, expect } from "vitest";
import type { JobDefinition, S3VolumeDefinition } from "@nosana/kit";

import {
  extractS3Volumes,
  hasS3Volumes,
  injectDeploymentVolumes,
  mergeTopLevelVolumes,
  stripS3Volumes,
} from "./jobDefinition.js";

const S3_DATASETS: S3VolumeDefinition = {
  type: "s3",
  bucket: "my-bucket/datasets",
  url: "https://r2.example.com",
  IAM: {
    REGION: "auto",
    ACCESS_KEY_ID: "ak-datasets",
    SECRET_ACCESS_KEY: "sk-datasets",
  },
};

const S3_MODELS: S3VolumeDefinition = {
  type: "s3",
  url: "s3://models-bucket/v1",
  IAM: {
    REGION: "us-east-1",
    ACCESS_KEY_ID: "ak-models",
    SECRET_ACCESS_KEY: "sk-models",
  },
};

const BASE_DEF: JobDefinition = {
  version: "0.1",
  ops: [
    {
      type: "container/run",
      id: "trainer",
      args: {
        image: "pytorch/pytorch",
        volumes: [
          { name: "datasets", dest: "/data", readonly: true },
          { name: "scratch", dest: "/tmp/scratch" },
        ],
      },
    },
  ],
};

describe("volumes jobDefinition helpers", () => {
  it("extracts only type: 's3' top-level volumes, preserving local volumes and op.args.volumes", () => {
    const submitted: JobDefinition = {
      ...BASE_DEF,
      volumes: {
        datasets: S3_DATASETS,
        scratch: { type: "local" },
      },
    };

    const { jobDefinition, volumes } = extractS3Volumes(submitted);

    expect(volumes).toEqual({ datasets: S3_DATASETS });
    expect(jobDefinition.volumes).toEqual({ scratch: { type: "local" } });
    // Op-level mount definitions remain untouched on the revision.
    expect(jobDefinition.ops).toEqual(BASE_DEF.ops);
  });

  it("removes the volumes key completely when all declared volumes were S3", () => {
    const submitted: JobDefinition = {
      ...BASE_DEF,
      volumes: { datasets: S3_DATASETS },
    };

    const { jobDefinition, volumes } = extractS3Volumes(submitted);

    expect(volumes).toEqual({ datasets: S3_DATASETS });
    expect("volumes" in jobDefinition).toBe(false);
    expect(stripS3Volumes(submitted)).toEqual(jobDefinition);
  });

  it("returns the definition untouched when there are no S3 volumes", () => {
    const localOnly: JobDefinition = {
      ...BASE_DEF,
      volumes: { scratch: { type: "local" } },
    };

    expect(hasS3Volumes(localOnly)).toBe(false);
    const { jobDefinition, volumes } = extractS3Volumes(localOnly);
    expect(volumes).toEqual({});
    expect(jobDefinition).toBe(localOnly);
  });

  it("declares deployment volumes beside local ones and mounts each where resolveVolumeOps puts it", () => {
    const stored: JobDefinition = {
      ...BASE_DEF,
      volumes: { scratch: { type: "local" } },
      ops: [
        ...BASE_DEF.ops,
        { type: "container/run", id: "evaluator", args: { image: "evaluator" } },
      ],
    };

    const served = injectDeploymentVolumes(stored, [
      { name: "datasets", volume: S3_DATASETS },
      { name: "models", volume: S3_MODELS, ops: [{ id: "evaluator", target: "/home/models", readonly: true }] },
      { name: "logs", volume: S3_DATASETS, ops: [{ id: "trainer", target: "/mnt/nosana/volumes/logs" }, { id: "evaluator", target: "/mnt/nosana/volumes/logs" }] },
    ]);

    expect(served.volumes).toEqual({
      scratch: { type: "local" },
      datasets: S3_DATASETS,
      models: S3_MODELS,
      logs: S3_DATASETS,
    });
    expect(served.ops.map(({ id, args }) => [id, (args as { volumes?: unknown }).volumes])).toEqual([
      [
        "trainer",
        [
          { name: "datasets", dest: "/data", readonly: true },
          { name: "scratch", dest: "/tmp/scratch" },
          { name: "logs", dest: "/mnt/nosana/volumes/logs", readonly: false },
        ],
      ],
      [
        "evaluator",
        [
          { name: "models", dest: "/home/models", readonly: true },
          { name: "logs", dest: "/mnt/nosana/volumes/logs", readonly: false },
        ],
      ],
    ]);
    expect(stored.ops[1]).toEqual({ type: "container/run", id: "evaluator", args: { image: "evaluator" } });
  });

  it("returns the definition itself when the deployment has no volumes", () => {
    expect(injectDeploymentVolumes(BASE_DEF, [])).toBe(BASE_DEF);
  });

  it("lets top-level create volumes override inline S3 entries of the same name", () => {
    const merged = mergeTopLevelVolumes(
      { datasets: S3_DATASETS },
      { datasets: S3_MODELS, extra: S3_DATASETS }
    );

    expect(merged).toEqual({ datasets: S3_MODELS, extra: S3_DATASETS });
  });
});
