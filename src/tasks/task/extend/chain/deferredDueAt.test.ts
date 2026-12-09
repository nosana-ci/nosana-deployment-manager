import { describe, it, expect, vi, afterEach } from "vitest";

import { deferredDueAt } from "./deferredDueAt.js";

const NOW = new Date("2026-01-01T00:00:00Z");

afterEach(() => {
  vi.useRealTimers();
});

describe("deferredDueAt", () => {
  it("keeps a due time at least a minute away", () => {
    vi.useFakeTimers({ now: NOW });
    const later = new Date(NOW.getTime() + 10 * 60_000);

    expect(deferredDueAt(later)).toEqual(later);
  });

  it("pushes a due time that is past or imminent to a minute from now", () => {
    vi.useFakeTimers({ now: NOW });

    expect(deferredDueAt(new Date(NOW.getTime() - 5_000))).toEqual(new Date(NOW.getTime() + 60_000));
  });
});
