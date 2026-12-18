import { describe, it, expect, vi, beforeEach } from "vitest";
import type { S3VolumeDefinition } from "@nosana/kit";

import {
  attachDeploymentVolume,
  detachDeploymentVolume,
  updateDeploymentVolume,
  VolumeAlreadyExistsError,
  type VolumeCollections,
} from "./store.js";
import { deleteAllDeploymentVolumes, upsertDeploymentVolumes } from "./lifecycleStore.js";

const S3_A: S3VolumeDefinition = {
  type: "s3",
  bucket: "bucket-a",
  IAM: { REGION: "us-east-1", ACCESS_KEY_ID: "ak-a", SECRET_ACCESS_KEY: "sk-a" },
};

const S3_B: S3VolumeDefinition = {
  type: "s3",
  bucket: "bucket-b",
  IAM: { REGION: "eu-west-1", ACCESS_KEY_ID: "ak-b", SECRET_ACCESS_KEY: "sk-b" },
};

function makeMockDb() {
  return {
    volumes: {
      find: vi.fn(),
      findOne: vi.fn(),
      insertOne: vi.fn().mockResolvedValue({ acknowledged: true }),
      insertMany: vi.fn().mockResolvedValue({ acknowledged: true }),
      updateOne: vi.fn().mockResolvedValue({ acknowledged: true }),
      deleteMany: vi.fn().mockResolvedValue({ deletedCount: 1 }),
    },
    deployment_volumes: {
      find: vi.fn(),
      findOne: vi.fn(),
      insertOne: vi.fn().mockResolvedValue({ acknowledged: true }),
      insertMany: vi.fn().mockResolvedValue({ acknowledged: true }),
      updateOne: vi.fn().mockResolvedValue({ acknowledged: true }),
      deleteOne: vi.fn().mockResolvedValue({ deletedCount: 1 }),
      deleteMany: vi.fn().mockResolvedValue({ deletedCount: 1 }),
      distinct: vi.fn().mockResolvedValue([]),
    },
  };
}

describe("volume store and lifecycleStore", () => {
  let db: ReturnType<typeof makeMockDb>;
  const now = new Date("2026-12-17T00:00:00.000Z");

  beforeEach(() => {
    db = makeMockDb();
  });

  it("throws VolumeAlreadyExistsError on duplicate attachment or Mongo duplicate-key 11000", async () => {
    db.deployment_volumes.findOne.mockResolvedValueOnce({ deployment: "dep-1", name: "data", volume_id: "v1" });
    await expect(
      attachDeploymentVolume(db as unknown as VolumeCollections, {
        deployment: "dep-1",
        owner: "owner-1",
        name: "data",
        volume: S3_A,
        now,
      })
    ).rejects.toThrow(VolumeAlreadyExistsError);

    db.deployment_volumes.findOne.mockResolvedValueOnce(null);
    db.deployment_volumes.insertOne.mockRejectedValueOnce(Object.assign(new Error("dup"), { code: 11000 }));
    await expect(
      attachDeploymentVolume(db as unknown as VolumeCollections, {
        deployment: "dep-1",
        owner: "owner-1",
        name: "data",
        volume: S3_A,
        now,
      })
    ).rejects.toThrow(VolumeAlreadyExistsError);
  });

  it("preserves volume docs still referenced by another deployment on detach", async () => {
    db.deployment_volumes.findOne.mockResolvedValue({ deployment: "dep-1", name: "shared", volume_id: "v-shared" });
    db.deployment_volumes.distinct.mockResolvedValue(["v-shared"]);

    const removed = await detachDeploymentVolume(db as unknown as VolumeCollections, "dep-1", "shared");

    expect(removed).toBe(true);
    expect(db.deployment_volumes.deleteOne).toHaveBeenCalledWith({ deployment: "dep-1", name: "shared" }, undefined);
    expect(db.volumes.deleteMany).not.toHaveBeenCalled();
  });

  it("upserts existing revision volumes in place and inserts new ones without touching others", async () => {
    db.deployment_volumes.findOne
      .mockResolvedValueOnce({ deployment: "dep-1", name: "existing", volume_id: "v-old" })
      .mockResolvedValueOnce(null);

    await upsertDeploymentVolumes(db as unknown as VolumeCollections, {
      deployment: "dep-1",
      owner: "owner-1",
      volumes: { existing: S3_B, fresh: S3_A },
      now,
    });

    expect(db.volumes.updateOne).toHaveBeenCalledWith(
      { id: "v-old" },
      { $set: expect.objectContaining({ updated_at: now }) },
      undefined
    );
    expect(db.volumes.insertOne).toHaveBeenCalledWith(
      expect.objectContaining({ owner: "owner-1", provider: "byo", type: "s3" }),
      undefined
    );
    expect(db.deployment_volumes.insertOne).toHaveBeenCalledWith(
      expect.objectContaining({ deployment: "dep-1", name: "fresh" }),
      undefined
    );
  });

  it("deletes all bindings for a deployment and only unreferenced BYO volumes", async () => {
    db.deployment_volumes.find.mockReturnValue({
      toArray: async () => [{ volume_id: "v-orphan" }, { volume_id: "v-shared" }],
    });
    db.deployment_volumes.distinct.mockResolvedValue(["v-shared"]);

    await deleteAllDeploymentVolumes(db as unknown as VolumeCollections, "dep-1");

    expect(db.deployment_volumes.deleteMany).toHaveBeenCalledWith({ deployment: "dep-1" }, undefined);
    expect(db.volumes.deleteMany).toHaveBeenCalledWith(
      { id: { $in: ["v-orphan"] }, provider: "byo" },
      undefined
    );
  });

  it("updates volume config and ops without introducing any hot_mount flag", async () => {
    db.deployment_volumes.findOne.mockResolvedValue({
      deployment: "dep-1",
      owner: "owner-1",
      name: "data",
      volume_id: "v1",
      created_at: now,
      updated_at: now,
    });
    db.volumes.findOne.mockResolvedValue({
      id: "v1",
      owner: "owner-1",
      provider: "byo",
      type: "s3",
      config: { bucket: "bucket-a", iam: { region: "us-east-1", access_key_id: "ak", secret_access_key: "sk" } },
      created_at: now,
      updated_at: now,
    });

    const updated = await updateDeploymentVolume(db as unknown as VolumeCollections, {
      deployment: "dep-1",
      name: "data",
      volume: S3_B,
      ops: [{ id: "trainer", target: "/data", readonly: true }],
      now,
    });

    expect(updated?.binding).not.toHaveProperty("hot_mount");
    expect(updated?.binding.ops).toEqual([{ id: "trainer", target: "/data", readonly: true }]);
  });
});
