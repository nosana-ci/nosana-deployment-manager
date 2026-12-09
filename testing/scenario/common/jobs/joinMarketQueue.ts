import { expect } from 'vitest';
import { address } from '@nosana/kit';

import { deployerClient } from '../../setup.js';
import { hostManagerMock } from '../../mocks/hostManagerMock.js';

/**
 * Queue the test node in a market. `getMarketAddress` is read when the step
 * runs: a deployment placed by requirements has no market, so it fails there.
 */
export function joinMarketQueue(
  getMarketAddress: () => string | null,
  options: { verifyQueued?: boolean } = {}
) {
  return async () => {
    const market = getMarketAddress();
    if (market === null) throw new Error('joinMarketQueue needs a market: this deployment has none');
    const marketAddress = address(market);
    const { verifyQueued = true } = options;

    // Try to join the queue
    const instruction = await deployerClient.jobs.work({
      market: marketAddress,
    });

    try {
      await deployerClient.solana.buildSignAndSend(instruction);
    } catch (error: unknown) {
      // If node is already in queue, that's fine - we can continue
      const err = error as { details?: { cause?: { context?: { code?: number } } }; context?: { logs?: string[] } };
      const errorCode = err?.details?.cause?.context?.code;
      const errorLogs = err?.context?.logs || [];
      const hasNodeAlreadyQueued = errorCode === 6014 || errorLogs.some(log => log.includes('NodeAlreadyQueued'));

      if (!hasNodeAlreadyQueued) {
        // Re-throw if it's a different error
        throw error;
      }
    }

    const nodeAddress = deployerClient.wallet!.address.toString();
    if (verifyQueued) {
      // Verify the market account is accessible (node should be in queue now)
      const marketAfter = await deployerClient.jobs.market(marketAddress);
      // Verify our node address is in the queue
      const queueAddresses = marketAfter.queue.map((addr) => addr.toString());
      expect(queueAddresses).toContain(nodeAddress);
    }
    // The mocked host-manager hands out what the tests say is queued.
    await hostManagerMock.enqueue(nodeAddress);
  };
}

