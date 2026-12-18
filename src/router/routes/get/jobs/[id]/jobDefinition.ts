import { RouteHandler } from "fastify";
import { JobState as KitJobState } from "@nosana/kit";

import { ErrorMessages } from "../../../../../errors/index.js";
import { injectSsh } from "../../../../../ssh/index.js";
import { JobState } from "../../../../../types/index.js";
import { injectDeploymentVolumes, loadDeploymentVolumeEntries } from "../../../../../volumes/index.js";

import type { JobDefinitionHandlerError, JobDefinitionHandlerSuccess } from "../../../../schema/get/index.schema.js";

function isJobEnded(dbState: JobState | undefined, onchainState: KitJobState | undefined): boolean {
  if (onchainState !== undefined && onchainState !== KitJobState.RUNNING) return true;
  return dbState === JobState.COMPLETED || dbState === JobState.STOPPED;
}

export const jobDefinitionHandler: RouteHandler<{
  Params: { job: string };
  Reply: JobDefinitionHandlerSuccess | JobDefinitionHandlerError;
}> = async (req, res) => {
  const { db } = res.locals;
  const jobId = req.params.job;

  try {
    const job = await db.jobs.findOne({ job: jobId });

    if (!job) {
      res.status(404).send({ error: ErrorMessages.job.NOT_FOUND });
      return;
    }

    if (isJobEnded(job.state, res.locals.onchainJobState)) {
      res.status(403).send({ error: ErrorMessages.job.JOB_NOT_RUNNING });
      return;
    }

    // A confidential job's node takes its definition from here rather than
    // IPFS, so it is served the deployment's ACTIVE revision, whichever one it
    // was listed for, with the CURRENT SSH keys: a job that starts after a
    // revision change runs the new definition straight away, and with the
    // deployment's CURRENT volumes mounted from its first container. Only that one
    // revision is fetched: a $lookup of every revision (each carrying a full
    // job_definition) can exceed the 16MB reply cap.
    const deployment = await db.deployments.findOne(
      { id: job.deployment },
      { projection: { active_revision: 1, ssh_public_keys: 1 } }
    );
    const revision = deployment
      ? await db.revisions.findOne({ deployment: job.deployment, revision: deployment.active_revision })
      : null;

    if (!deployment || !revision) {
      res.status(404).send({ error: ErrorMessages.job.FAILED_TO_FIND_JOB_DEFINITION });
      return;
    }

    // Fenced on the revision read above, so a concurrent UPDATE's move wins.
    if (job.revision !== revision.revision) {
      await db.jobs.updateOne(
        { job: jobId, revision: job.revision },
        { $set: { revision: revision.revision, updated_at: new Date() } }
      );
    }

    const withSsh = injectSsh(revision.job_definition, deployment.ssh_public_keys);
    const volumeEntries = await loadDeploymentVolumeEntries(db, job.deployment);
    res.status(200).send(injectDeploymentVolumes(withSsh, volumeEntries));
  } catch (error) {
    res.log.error(error);
    res
      .status(500)
      .send({ error: ErrorMessages.generic.SOMETHING_WENT_WRONG });
  }
}
