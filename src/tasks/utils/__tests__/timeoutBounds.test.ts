import { describe, it, expect } from "vitest";

import { DeploymentStrategy } from "../../../types/index.js";
import {
  computeExtendBufferSeconds,
  computeExtendDeltaSeconds,
  computeExtendDueAt,
  computeListTimeoutSeconds,
  computeRotationDueAt,
  shouldContinueExtending,
} from "../timeoutBounds.js";

describe("computeListTimeoutSeconds", () => {
  it("clamps deployment timeout to market.jobTimeout", () => {
    expect(computeListTimeoutSeconds(180, 3600)).toBe(3600);
    expect(computeListTimeoutSeconds(30, 3600)).toBe(1800);
  });

  it("uses full market.jobTimeout when deployment timeout is omitted", () => {
    expect(computeListTimeoutSeconds(undefined, 3600)).toBe(3600);
  });
});

describe("shouldContinueExtending", () => {
  it("always returns true when deployment timeout is omitted", () => {
    expect(shouldContinueExtending({ strategy: DeploymentStrategy.INFINITE, timeout: undefined }, 100_000)).toBe(true);
    expect(shouldContinueExtending({ strategy: DeploymentStrategy["SIMPLE-EXTEND"], timeout: undefined }, 100_000)).toBe(true);
  });

  it("always returns true for SIMPLE-EXTEND even when timeout is set", () => {
    expect(shouldContinueExtending({ strategy: DeploymentStrategy["SIMPLE-EXTEND"], timeout: 60 }, 7200)).toBe(true);
  });

  it("returns true for SIMPLE/SCHEDULED/INFINITE with timeout only while on-chain timeout < target", () => {
    for (const strategy of [DeploymentStrategy.SIMPLE, DeploymentStrategy.SCHEDULED, DeploymentStrategy.INFINITE]) {
      expect(shouldContinueExtending({ strategy, timeout: 120 }, 3600)).toBe(true);
      expect(shouldContinueExtending({ strategy, timeout: 120 }, 7200)).toBe(false);
      expect(shouldContinueExtending({ strategy, timeout: 120 }, 9000)).toBe(false);
    }
  });
});

describe("computeExtendBufferSeconds", () => {
  it("uses 10% clamped to [60s, 300s]", () => {
    expect(computeExtendBufferSeconds(3600)).toBe(300);
    expect(computeExtendBufferSeconds(1800)).toBe(180);
    expect(computeExtendBufferSeconds(300)).toBe(60);
    expect(computeExtendBufferSeconds(60)).toBe(30); // capped at half period
  });
});

describe("computeExtendDueAt", () => {
  it("anchors to on-chain timeStart + currentTimeout - buffer with zero drift", () => {
    const due = computeExtendDueAt({
      deployment: { timeout: undefined },
      timeStartSeconds: 1_700_000_000,
      currentJobTimeoutSeconds: 6900,
      marketTimeoutSeconds: 3600,
    });
    expect(due).toEqual(new Date((1_700_000_000 + 6900 - 300) * 1000));
  });

  it("uses the deployment timeout as the period when shorter than the market timeout", () => {
    const due = computeExtendDueAt({
      deployment: { timeout: 30 },
      timeStartSeconds: 1_700_000_000,
      currentJobTimeoutSeconds: 3600,
      marketTimeoutSeconds: 3600,
    });
    // 30m period -> 180s buffer (10% of 1800s)
    expect(due).toEqual(new Date((1_700_000_000 + 3600 - 180) * 1000));
  });

  it("falls back to current time rather than 1970 when timeStartSeconds is 0", () => {
    const before = Date.now();
    const due = computeExtendDueAt({
      deployment: { timeout: 120 },
      timeStartSeconds: 0,
      currentJobTimeoutSeconds: 3600,
      marketTimeoutSeconds: 3600,
    });
    expect(due.getTime()).toBeGreaterThanOrEqual(before + 3299 * 1000);
  });
});

describe("computeExtendDeltaSeconds", () => {
  it("clamps to worked + marketTimeout - currentTimeout for multi-period bounded jobs", () => {
    // Target 150m (9000s) on 60m (3600s) market; worked 55m (3300s)
    const first = computeExtendDeltaSeconds({
      deployment: { strategy: DeploymentStrategy.SIMPLE, timeout: 150 },
      currentJobTimeoutSeconds: 3600,
      timeStartSeconds: 1000,
      marketTimeoutSeconds: 3600,
      nowSeconds: 1000 + 3300,
    });
    expect(first).toEqual({ kind: "extend", seconds: 3300 });

    // Second extend at worked = 6600s, currentTimeout = 6900s -> remaining to 9000 is 2100s (< maxAllowed 3300s)
    const second = computeExtendDeltaSeconds({
      deployment: { strategy: DeploymentStrategy.SIMPLE, timeout: 150 },
      currentJobTimeoutSeconds: 6900,
      timeStartSeconds: 1000,
      marketTimeoutSeconds: 3600,
      nowSeconds: 1000 + 6600,
    });
    expect(second).toEqual({ kind: "extend", seconds: 2100 });

    // Once at 9000s -> already_met
    const done = computeExtendDeltaSeconds({
      deployment: { strategy: DeploymentStrategy.SIMPLE, timeout: 150 },
      currentJobTimeoutSeconds: 9000,
      timeStartSeconds: 1000,
      marketTimeoutSeconds: 3600,
      nowSeconds: 1000 + 8700,
    });
    expect(done).toEqual({ kind: "already_met" });
  });

  it("returns too_early when job still has a full marketTimeout of unworked time", () => {
    expect(
      computeExtendDeltaSeconds({
        deployment: { strategy: DeploymentStrategy.INFINITE, timeout: undefined },
        currentJobTimeoutSeconds: 3600,
        timeStartSeconds: 1000,
        marketTimeoutSeconds: 3600,
        nowSeconds: 1000,
      })
    ).toEqual({ kind: "too_early" });
  });

  it("respects SIMPLE-EXTEND chunk size when shorter than marketTimeout", () => {
    expect(
      computeExtendDeltaSeconds({
        deployment: { strategy: DeploymentStrategy["SIMPLE-EXTEND"], timeout: 30 },
        currentJobTimeoutSeconds: 1800,
        timeStartSeconds: 1000,
        marketTimeoutSeconds: 3600,
        nowSeconds: 1000 + 1620,
      })
    ).toEqual({ kind: "extend", seconds: 1800 });
  });
});

describe("computeRotationDueAt", () => {
  it("anchors to timeStart when positive", () => {
    expect(computeRotationDueAt(1_700_000_000, 120, 20)).toEqual(
      new Date((1_700_000_000 + 100 * 60) * 1000)
    );
  });
});
