import { expect } from 'vitest';
import { address } from '@nosana/kit';
import { getUpdateInstruction } from '@nosana/jobs-program';

import { deployerClient } from '../../setup.js';

/**
 * The market authority's `update`, changing only the market's `jobTimeout`:
 * every other setting is sent back as the chain holds it.
 */
export function setMarketJobTimeout(getMarketAddress: () => string, jobTimeoutSeconds: number) {
  return async () => {
    const market = await deployerClient.jobs.market(address(getMarketAddress()));
    const instruction = getUpdateInstruction(
      {
        market: market.address,
        accessKey: market.nodeAccessKey,
        authority: deployerClient.wallet!,
        jobExpiration: market.jobExpiration,
        jobPrice: market.jobPrice,
        jobType: market.jobType,
        nodeStakeMinimum: market.nodeXnosMinimum,
        jobTimeout: jobTimeoutSeconds,
      },
      { programAddress: deployerClient.config.programs.jobsAddress }
    );
    await deployerClient.solana.buildSignAndSend(instruction);

    const updated = await deployerClient.jobs.market(market.address);
    expect(Number(updated.jobTimeout)).toBe(jobTimeoutSeconds);
  };
}
