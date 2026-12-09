import fs from 'fs';
import os from 'os';
import { createNosanaClient, NosanaClient } from '@nosana/kit';
import { createKeyPairSignerFromPrivateKeyBytes } from '@solana/signers';

import { encryptWithKey } from '../../../src/vault/encrypt.js';

export const createKitClient = async (backendUrl: string, keyPath: string): Promise<{
  client: NosanaClient,
  encryptedPrivateKey: string
}> => {
  const privateKeyRaw = JSON.parse(
    fs.readFileSync(keyPath.startsWith("~") ? os.homedir() + keyPath.slice(1) : keyPath, 'utf8')
  );

  if (!privateKeyRaw) {
    throw new Error("Key file not found.");
  }

  const client = createNosanaClient('devnet', {
    logLevel: 'none',
    api: {
      deployment_manager_url: backendUrl,
    }
  });

  const privateKey = new Uint8Array(privateKeyRaw).slice(0, 32)
  client.wallet = await createKeyPairSignerFromPrivateKeyBytes(
    privateKey
  );

  const encryptedPrivateKey = encryptWithKey(
    privateKey.toString()
  );

  return {
    client,
    encryptedPrivateKey
  };
};