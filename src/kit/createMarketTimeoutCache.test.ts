import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("./index.js", () => ({ getKit: vi.fn() }));

import { createMarketTimeoutCache, type MarketTimeoutCache } from "./createMarketTimeoutCache.js";

const readJobTimeout = vi.fn<(marketAddress: string) => Promise<number>>();
let cache: MarketTimeoutCache;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
  readJobTimeout.mockReset();
  cache = createMarketTimeoutCache(readJobTimeout);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("createMarketTimeoutCache", () => {
  it("fetches on-chain jobTimeout and caches it within TTL", async () => {
    readJobTimeout.mockResolvedValueOnce(3600);

    expect(await cache.get("market-1")).toBe(3600);
    expect(await cache.get("market-1")).toBe(3600);
    expect(readJobTimeout).toHaveBeenCalledTimes(1);

    // After TTL expires, fetches again
    vi.advanceTimersByTime(61_000);
    readJobTimeout.mockResolvedValueOnce(7200);
    expect(await cache.get("market-1")).toBe(7200);
    expect(readJobTimeout).toHaveBeenCalledTimes(2);
  });

  it("deduplicates concurrent RPC lookups for the same market", async () => {
    readJobTimeout.mockResolvedValueOnce(1800);

    const [a, b] = await Promise.all([cache.get("market-1"), cache.get("market-1")]);

    expect(a).toBe(1800);
    expect(b).toBe(1800);
    expect(readJobTimeout).toHaveBeenCalledTimes(1);
  });

  it("serves updates recorded from live market account events without RPC", async () => {
    cache.record("market-1", 5400);

    expect(await cache.get("market-1")).toBe(5400);
    expect(readJobTimeout).not.toHaveBeenCalled();
  });

  it("re-reads a forgotten market within its TTL", async () => {
    readJobTimeout.mockResolvedValueOnce(3600).mockResolvedValueOnce(1800);
    await cache.get("market-1");

    cache.forget("market-1");

    expect(await cache.get("market-1")).toBe(1800);
    expect(readJobTimeout).toHaveBeenCalledTimes(2);
  });

  it("throws when on-chain market jobTimeout is non-positive or invalid", async () => {
    readJobTimeout.mockResolvedValueOnce(0);

    await expect(cache.get("market-bad")).rejects.toThrow("invalid on-chain jobTimeout");
  });
});
