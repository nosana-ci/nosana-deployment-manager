import type { Db } from "mongodb";

export default async function addVolumeIndexes(db: Db) {
  await db.collection("volumes").createIndex(
    { id: 1 },
    { name: "idx_volumes_id", unique: true },
  );
  await db.collection("volumes").createIndex(
    { owner: 1, created_at: -1 },
    { name: "idx_volumes_owner_created" },
  );

  await db.collection("deployment_volumes").createIndex(
    { deployment: 1, name: 1 },
    { name: "idx_deployment_volumes_deployment_name", unique: true },
  );
  await db.collection("deployment_volumes").createIndex(
    { volume_id: 1 },
    { name: "idx_deployment_volumes_volume_id" },
  );
}
