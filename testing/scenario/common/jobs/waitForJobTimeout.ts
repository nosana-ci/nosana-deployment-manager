import { expect } from 'vitest';
import { address } from '@nosana/kit';

import { deployerClient } from '../../setup.js';
import { State } from '../../utils/createState.js';

/** Wait until the job's on-chain timeout (seconds from its start) is at least `reach`. */
export function waitForJobTimeout(
  state: State<string>,
  { reach, within }: { reach: number; within: number }
) {
  return async () => {
    await expect.poll(
      async () => Number((await deployerClient.jobs.get(address(state.get())))?.timeout),
      { message: `Waiting for job timeout to reach ${reach}s`, timeout: within * 1000 }
    ).toBeGreaterThanOrEqual(reach);
  };
}
