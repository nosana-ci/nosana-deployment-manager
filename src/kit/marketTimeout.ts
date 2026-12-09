import { address } from "@nosana/kit";

import { createMarketTimeoutCache } from "./createMarketTimeoutCache.js";
import { getKit } from "./index.js";

/**
 * The process-wide cache, alongside the kit client it reads through. Live
 * `onMarketUpdate` account events refresh it in worker mode.
 */
const marketTimeouts = createMarketTimeoutCache(async (marketAddress) => {
  const market = await getKit().jobs.market(address(marketAddress));
  return Number(market.jobTimeout);
});

export const getMarketJobTimeout = marketTimeouts.get;
export const recordMarketJobTimeout = marketTimeouts.record;
export const forgetMarketJobTimeout = marketTimeouts.forget;
