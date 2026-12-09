/** How long a cached on-chain market jobTimeout stays fresh before re-reading. */
const MARKET_TIMEOUT_TTL_MS = 60_000;

type CacheEntry = {
  timeoutSeconds: number;
  expiresAt: number;
};

export type MarketTimeoutCache = {
  /** A market's maximum job timeout in seconds; throws when the market's value is not a positive number. */
  get: (marketAddress: string) => Promise<number>;
  /** Refresh one market from an already-decoded account; an invalid value is ignored. */
  record: (marketAddress: string, jobTimeoutSeconds: number) => void;
  /** Drop one market's cached value, so the next `get` reads the chain. */
  forget: (marketAddress: string) => void;
};

/**
 * A short-TTL cache of market job timeouts that deduplicates concurrent
 * lookups of the same market. `readJobTimeout` returns the raw on-chain value.
 */
export function createMarketTimeoutCache(
  readJobTimeout: (marketAddress: string) => Promise<number>
): MarketTimeoutCache {
  const entries = new Map<string, CacheEntry>();
  const inflight = new Map<string, Promise<number>>();

  const record = (marketAddress: string, jobTimeoutSeconds: number): void => {
    if (!Number.isFinite(jobTimeoutSeconds) || jobTimeoutSeconds <= 0) return;
    entries.set(marketAddress, {
      timeoutSeconds: Math.floor(jobTimeoutSeconds),
      expiresAt: Date.now() + MARKET_TIMEOUT_TTL_MS,
    });
  };

  const fetchAndRecord = async (marketAddress: string): Promise<number> => {
    const jobTimeout = await readJobTimeout(marketAddress);
    record(marketAddress, jobTimeout);
    const entry = entries.get(marketAddress);
    if (!entry) throw new Error(`Market ${marketAddress} has an invalid on-chain jobTimeout: ${jobTimeout}`);
    return entry.timeoutSeconds;
  };

  const get = async (marketAddress: string): Promise<number> => {
    const cached = entries.get(marketAddress);
    if (cached && cached.expiresAt > Date.now()) return cached.timeoutSeconds;

    const existing = inflight.get(marketAddress);
    if (existing) return existing;

    const request = fetchAndRecord(marketAddress).finally(() => inflight.delete(marketAddress));
    inflight.set(marketAddress, request);
    return request;
  };

  const forget = (marketAddress: string): void => {
    entries.delete(marketAddress);
  };

  return { get, record, forget };
}
