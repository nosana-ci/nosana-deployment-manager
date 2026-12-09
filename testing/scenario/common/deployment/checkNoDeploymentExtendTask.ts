import { expect } from 'vitest';
import type { Deployment } from '@nosana/api';

import { State } from '../../utils/createState.js';

export function checkNoDeploymentExtendTask(
  state: State<Deployment>,
  { job: expectedJob }: { job: State<string> }
) {
  return async () => {
    const deployment = state.get();

    const response = await deployment.getTasks();
    const hasExtendTask = response.tasks.some(({ job }) => {
      return job === expectedJob.get();
    });

    expect(hasExtendTask).toBe(false);
  };
}
