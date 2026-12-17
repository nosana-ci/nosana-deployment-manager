import type { RouteHandler } from "fastify";
import type { JobDefinition, S3VolumeDefinition } from "@nosana/kit";
import type { ClientSession } from "mongodb";

import { ErrorMessages } from "../../../../../errors/index.js";
import { withTransaction } from "../../../../../repositories/index.js";
import {
  extractS3Volumes,
  hasS3Volumes,
  MAX_HOT_VOLUMES_PER_DEPLOYMENT,
  resolveHotMountOps,
  upsertDeploymentVolumes,
} from "../../../../../volumes/index.js";

import type { HeadersSchema } from "../../../../schema/index.schema.js";
import type {
  DeploymentCreateRevisionError,
  DeploymentCreateRevisionSuccess,
} from "../../../../schema/post/index.schema.js";
import type { DeploymentDocument, Endpoint, RevisionDocument } from "../../../../../types/index.js";
import type { VolumeCollections } from "../../../../../volumes/index.js";

import { createNewDeploymentRevision } from "../create/deploymentCreate.factory.js";

type RevisionCollections = VolumeCollections & {
  revisions: {
    insertOne: (doc: RevisionDocument, opts?: { session?: ClientSession }) => Promise<{ acknowledged: boolean }>;
    find: (filter: { deployment: string }) => { toArray: () => Promise<RevisionDocument[]> };
  };
  deployments: {
    updateOne: (filter: object, update: object, opts?: { session?: ClientSession }) => Promise<{ matchedCount: number }>;
  };
};

class RevisionAbortError extends Error {
  constructor(
    public readonly status: 404 | 500,
    message: string
  ) {
    super(message);
  }
}

async function persistRevisionAtomically(
  db: RevisionCollections,
  deployment: Pick<DeploymentDocument, "id">,
  userId: string,
  built: {
    revision: RevisionDocument;
    endpoints: Endpoint[];
    ssh_public_keys?: string[];
    s3_volumes?: Record<string, S3VolumeDefinition>;
  }
): Promise<DeploymentCreateRevisionSuccess> {
  const { revision, endpoints, ssh_public_keys, s3_volumes } = built;
  const updated_at = new Date();

  // Atomically insert the revision, upsert its S3 volumes BEFORE activating
  // the revision (so no job ever sees the new revision without its volumes),
  // and move active_revision. Throwing aborts and rolls back all writes.
  await withTransaction(async (session) => {
    const { acknowledged } = await db.revisions.insertOne(revision, { session });
    if (!acknowledged) {
      throw new RevisionAbortError(500, ErrorMessages.deployments.FAILED_TO_CREATE_NEW_REVISION);
    }

    if (s3_volumes && Object.keys(s3_volumes).length > 0) {
      await upsertDeploymentVolumes(
        db,
        { deployment: deployment.id, owner: userId, volumes: s3_volumes, now: updated_at },
        session
      );
    }

    const { matchedCount } = await db.deployments.updateOne(
      { id: { $eq: deployment.id }, owner: { $eq: userId } },
      {
        $set: {
          active_revision: revision.revision,
          endpoints,
          updated_at,
          ...(ssh_public_keys && { ssh_public_keys }),
        },
      },
      { session }
    );
    if (matchedCount === 0) {
      throw new RevisionAbortError(404, ErrorMessages.deployments.NOT_FOUND);
    }
  });

  const allRevisions = await db.revisions.find({ deployment: deployment.id }).toArray();
  return {
    active_revision: revision.revision,
    endpoints,
    revisions: allRevisions.map((r) => ({ ...r, created_at: r.created_at.toISOString() })),
    updated_at: updated_at.toISOString(),
  };
}

async function loadExistingVolumeBindings(
  db: VolumeCollections,
  deploymentId: string
): Promise<Array<{ name: string; ops?: Array<{ id: string; target?: string; readonly?: boolean }> }>> {
  if (!db.deployment_volumes?.find) return [];
  const docs = await db.deployment_volumes.find({ deployment: deploymentId }).toArray();
  return docs.map(({ name, ops }) => ({ name, ops }));
}

function exceedsRevisionHotVolumeLimit(
  existing: ReadonlyArray<{ name: string; ops?: Array<{ id: string; target?: string; readonly?: boolean }> }>,
  incomingNames: readonly string[],
  definition: JobDefinition
): boolean {
  const byName = new Map(existing.map((entry) => [entry.name, entry.ops]));
  for (const name of incomingNames) {
    if (!byName.has(name)) byName.set(name, undefined);
  }
  let hotCount = 0;
  for (const [name, ops] of byName) {
    if (resolveHotMountOps(name, ops, definition).length > 0) hotCount += 1;
  }
  return hotCount > MAX_HOT_VOLUMES_PER_DEPLOYMENT;
}

export const deploymentCreateRevisionHandler: RouteHandler<{
  Body: JobDefinition;
  Params: { deployment: string };
  Headers: HeadersSchema;
  Reply: DeploymentCreateRevisionSuccess | DeploymentCreateRevisionError;
}> = async (req, res) => {
  const { db } = res.locals;
  const jobDefinition = req.body;
  const deployment = res.locals.deployment!;
  const userId = req.headers["x-user-id"];

  if (!deployment.confidential && hasS3Volumes(jobDefinition)) {
    res.status(400).send({ error: ErrorMessages.deployments.VOLUMES_REQUIRE_CONFIDENTIAL });
    return;
  }

  try {
    const existingBindings = await loadExistingVolumeBindings(db, deployment.id);
    const { volumes: incomingS3 } = extractS3Volumes(jobDefinition);
    if (exceedsRevisionHotVolumeLimit(existingBindings, Object.keys(incomingS3), jobDefinition)) {
      res.status(400).send({ error: ErrorMessages.deployments.VOLUME_LIMIT_REACHED });
      return;
    }

    // Numbered after the highest revision there is, not the active one: after
    // a rollback the active revision's successor already exists.
    const latest = await db.revisions.findOne(
      { deployment: deployment.id },
      { sort: { revision: -1 }, projection: { revision: 1 } }
    );

    const built = await createNewDeploymentRevision(
      latest?.revision ?? deployment.active_revision,
      deployment.id,
      deployment.vault,
      jobDefinition,
      {
        confidential: deployment.confidential,
        currentPublicKeys: deployment.ssh_public_keys,
        knownS3VolumeNames: existingBindings.map((b) => b.name),
      }
    );

    const reply = await persistRevisionAtomically(db, deployment, userId, built);
    res.status(200).send(reply);
  } catch (error) {
    if (error instanceof RevisionAbortError) {
      res.status(error.status).send({ error: error.message });
      return;
    }
    res.log.error(error);
    res.status(500).send({ error: ErrorMessages.generic.SOMETHING_WENT_WRONG });
  }
};
