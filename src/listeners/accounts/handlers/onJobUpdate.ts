import { Db } from "mongodb";
import { Job } from "@nosana/kit";

import { convertJobState } from "../helpers/index.js";
import { NosanaCollections } from "../../../definitions/collection.js";

import { type JobsDocument, JobState } from "../../../types/index.js";

export function guardAgainstDefaultNodeAddress(node: string | null): string | null {
  if (node === "11111111111111111111111111111111") {
    return null;
  }
  return node;
}

export async function onJobUpdate(
  db: Db,
  jobData: Job
): Promise<void> {
  const jobsCollection = db.collection<JobsDocument>(NosanaCollections.JOBS);
  const { address, node, state, timeStart, timeEnd, extensionRejected } = jobData;

  await jobsCollection.updateOne(
    {
      job: address.toString(),
      state: { $nin: [JobState.COMPLETED, JobState.STOPPED] } // required to ensure states don't regress
    },
    {
      $set: {
        state: convertJobState(state),
        time_start: Number(timeStart),
        node: guardAgainstDefaultNodeAddress(node),
        updated_at: new Date(),
        // On-chain timeEnd stays 0 until the job actually ends — leave the doc
        // field absent rather than storing a bogus epoch-0 stamp.
        ...(Number(timeEnd) ? { time_end: Number(timeEnd) } : {}),
        ...(extensionRejected ? { extension_rejected: true } : {}),
      },
    },
    { upsert: false }
  );
}