import { JobState, type JobsDocument } from "../../../types/index.js";

/** The jobs an UPDATE sends the active revision to: the running ones on any other revision. */
export function selectJobsToUpdate(jobs: JobsDocument[], activeRevision: number): JobsDocument[] {
  return jobs.filter(({ state, revision }) => state === JobState.RUNNING && revision !== activeRevision);
}
