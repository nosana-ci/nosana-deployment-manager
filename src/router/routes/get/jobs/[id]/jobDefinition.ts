import { RouteHandler } from "fastify";

import { ErrorMessages } from "../../../../../errors/index.js";
import { injectSsh } from "../../../../../ssh/index.js";

import type { JobDefinitionHandlerError, JobDefinitionHandlerSuccess } from "../../../../schema/get/index.schema.js";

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

    // A confidential job's node takes its definition from here rather than
    // IPFS, so it is served the deployment's ACTIVE revision, whichever one it
    // was listed for, with the CURRENT SSH keys: a job that starts after a
    // revision change runs the new definition straight away. Only that one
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

    res.status(200).send(injectSsh(revision.job_definition, deployment.ssh_public_keys));
  } catch (error) {
    res.log.error(error);
    res
      .status(500)
      .send({ error: ErrorMessages.generic.SOMETHING_WENT_WRONG });
  }
}
