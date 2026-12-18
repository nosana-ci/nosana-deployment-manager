import { JobState } from "@nosana/kit";
import { address } from "@solana/addresses";

import type { RouteHandler } from "fastify";

import { ErrorMessages } from "../../../errors/index.js";
import { getKit } from "../../../kit/index.js";
import { isSignedBy } from "./isSignedBy.js";

import type { HeadersSchema } from "../../schema/index.schema.js";

/**
 * Admits only the node a job was assigned to, by its signature over the job
 * address. It guards every route in its scope, with no exceptions by path. A
 * queued job has no node yet, so it admits no one: its node field is an unset
 * address, and a signature must never be checked against one.
 */
export const authJobHostMiddleware: RouteHandler<{
  Params: { job: string };
  Headers: HeadersSchema;
}> = async (req, res) => {
  if (typeof req.headers.authorization !== "string") {
    res.status(401).send("Unauthorized");
    return;
  }

  try {
    const job = await getKit().jobs.get(address(req.params.job));

    if (!job) {
      res.status(404).send("Job Not Found");
      return;
    }

    if (job.state === JobState.QUEUED) {
      res.status(403).send("Job must be running");
      return;
    }

    if (!isSignedBy(req.headers, job.node, req.params.job)) {
      res.status(401).send("Unauthorized");
      return;
    }

    if (res.locals) {
      res.locals.onchainJobState = job.state as JobState;
    }
  } catch (error) {
    if (error instanceof Error && error.message === "Account does not exist or has no data") {
      res.status(404).send("Job Account not found");
      return;
    }
    res.status(500).send(ErrorMessages.generic.SOMETHING_WENT_WRONG);
  }
};
