import { createNosanaClient, NosanaClient, PartialClientConfig } from "@nosana/kit";

import { getConfig } from "../config/index.js";

export let kit: NosanaClient;

export const initKit = (): NosanaClient => {
  kit = getKit();
  return kit;
}

export const getKit = (): NosanaClient => {
  if (kit) return kit;

  const config = getConfig();
  const kitOptions: PartialClientConfig = {}

  kitOptions.api = {
    ...(config.client_manager_url && { client_manager_url: config.client_manager_url }),
    // Nodes answer under the FRPS domain, like the deployment endpoints.
    node_domain: config.frps_public_address,
  };

  if (config.rpc_network) {
    kitOptions.solana = {
      rpcEndpoint: config.rpc_network,
      // localnet only: the kit's profile hardcodes ws://127.0.0.1:8900; override
      // it. Undefined elsewhere so the kit derives wss:// from the https rpc.
      ...(config.ws_network && { wsEndpoint: config.ws_network }),
    };
  }

  kit = createNosanaClient(config.network, kitOptions);
  return kit;
};

/** A job account as the kit reads it from the chain. */
export type OnchainJob = Awaited<ReturnType<NosanaClient["jobs"]["get"]>>;
