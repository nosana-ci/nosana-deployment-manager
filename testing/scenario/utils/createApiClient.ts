import { vi } from 'vitest';
import { NosanaClient } from '@nosana/kit';
import { createDeploymentManagerClient, type DeploymentManagerClient } from '@nosana/api/dist/client/deployment-manager/index.js';

/**
 * A raw, typed client for the local deployment manager's routes, signed in as
 * the deployer's wallet. Its chain integration is stubbed: these calls only
 * read and change deployments.
 */
export function createApiClient(deployerClient: NosanaClient): DeploymentManagerClient {
  return createDeploymentManagerClient('localnet', {
    identifier: deployerClient.wallet?.address.toString() || '',
    generate: deployerClient.authorization.generate,
    solana: {
      getBalance: vi.fn().mockResolvedValue({ SOL: 100, NOS: 1000 }),
      transferTokensToRecipient: vi.fn().mockResolvedValue(undefined),
      deserializeSignSendAndConfirmTransaction: vi.fn().mockResolvedValue(undefined),
    },
  }, { deployment_manager_url: process.env.BACKEND_URL });
}
