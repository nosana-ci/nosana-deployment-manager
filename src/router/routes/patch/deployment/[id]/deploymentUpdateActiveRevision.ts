import type { RouteHandler } from "fastify";
import type { JobDefinition } from "@nosana/kit";

import { ErrorMessages } from "../../../../../errors/index.js";
import { getKit } from "../../../../../kit/index.js";
import { injectSsh } from "../../../../../ssh/index.js";

import type { HeadersSchema } from "../../../../schema/index.schema.js";
import type {
  DeploymentUpdateActiveRevisionSuccess,
  DeploymentUpdateActiveRevisionError,
} from "../../../../schema/patch/index.schema.js";
import type { Collections, DeploymentDocument, RevisionDocument } from "../../../../../types/index.js";
import { createDeploymentRevisionEndpoints } from "../../../post/deployments/create/deploymentCreate.factory.js";
import { listDeploymentVolumeBindings } from "../../../../../volumes/store.js";
import { deploymentVolumeMountsProblem } from "../../../../../volumes/deploymentVolumeMountsProblem.js";

type ActivationProblem = { status: 400 | 409; error: string };

/**
 * Why `revision` cannot become active: an S3 volume it needs is no longer
 * attached (409), or the deployment's volumes as they are now do not fit its
 * operations (400), checked as when the revision was created.
 */
async function revisionActivationProblem(
  db: Pick<Collections, "deployment_volumes">,
  deploymentId: string,
  revision: Pick<RevisionDocument, "revision" | "job_definition" | "s3_volume_names">
): Promise<ActivationProblem | null> {
  const bindings = await listDeploymentVolumeBindings(db, deploymentId);
  const attached = new Set(bindings.map(({ name }) => name));
  const missing = (revision.s3_volume_names ?? []).filter((name) => !attached.has(name));
  if (missing.length > 0) {
    return {
      status: 409,
      error: `Cannot activate revision ${revision.revision}: required S3 volume(s) ${missing.join(", ")} are no longer attached to this deployment.`,
    };
  }
  const mountsProblem = deploymentVolumeMountsProblem(revision.job_definition, bindings);
  return mountsProblem ? { status: 400, error: `Cannot activate revision ${revision.revision}: ${mountsProblem}` } : null;
}

async function repinPublicRevision(
  revisions: Pick<Collections["revisions"], "updateOne">,
  deployment: Pick<DeploymentDocument, "id" | "confidential" | "ssh_public_keys">,
  activeRevision: number,
  jobDefinition: JobDefinition
): Promise<void> {
  if (deployment.confidential) return;
  const ipfs_definition_hash = await getKit().ipfs.pin(
    injectSsh(jobDefinition, deployment.ssh_public_keys)
  );
  await revisions.updateOne(
    { deployment: deployment.id, revision: activeRevision },
    { $set: { ipfs_definition_hash } }
  );
}

export const deploymentUpdateActiveRevisionHandler: RouteHandler<{
  Body: { active_revision: number };
  Params: { deployment: string };
  Headers: HeadersSchema;
  Reply: DeploymentUpdateActiveRevisionSuccess | DeploymentUpdateActiveRevisionError;
}> = async (req, res) => {
  const { db } = res.locals;
  const active_revision = req.body.active_revision;
  const deployment = res.locals.deployment!;
  const userId = req.headers["x-user-id"];

  const revision = await db.revisions.findOne({ deployment: deployment.id, revision: active_revision });
  if (!revision) {
    res.status(400).send({ error: ErrorMessages.deployments.INVALID_ACTIVE_REVISION });
    return;
  }
  if (revision.revision === deployment.active_revision) {
    res.status(400).send({ error: ErrorMessages.deployments.REVISION_ALREADY_ACTIVE });
    return;
  }

  try {
    const activationProblem = await revisionActivationProblem(db, deployment.id, revision);
    if (activationProblem) {
      res.status(activationProblem.status).send({ error: activationProblem.error });
      return;
    }

    const updated_at = new Date();
    const endpoints = createDeploymentRevisionEndpoints(deployment.id, deployment.vault, revision.job_definition);

    // Re-pinned BEFORE the swap, so a LIST of the newly active revision never reads a stale pin.
    await repinPublicRevision(db.revisions, deployment, active_revision, revision.job_definition);

    const { matchedCount } = await db.deployments.updateOne(
      { id: { $eq: deployment.id }, owner: { $eq: userId }, active_revision: { $ne: active_revision } },
      { $set: { active_revision, endpoints, updated_at } }
    );
    if (matchedCount === 0) {
      res.status(400).send({ error: ErrorMessages.deployments.REVISION_ALREADY_ACTIVE });
      return;
    }

    res.status(200).send({ active_revision, endpoints, updated_at: updated_at.toISOString() });
  } catch (error) {
    res.log.error(error);
    res.status(500).send({ error: ErrorMessages.generic.SOMETHING_WENT_WRONG });
  }
};
