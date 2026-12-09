import { describe, it, expect } from "vitest";

import { fitListTimeout } from "./fitListTimeout.js";

describe("fitListTimeout", () => {
  it("clamps the deployment's timeout to the market when nothing is frozen yet", () => {
    expect(fitListTimeout(undefined, 180, 3600)).toBe(3600);
    expect(fitListTimeout(undefined, 45, 3600)).toBe(2700);
    expect(fitListTimeout(undefined, undefined, 3600)).toBe(3600);
  });

  it("keeps a frozen timeout that still fits the market", () => {
    expect(fitListTimeout(1800, 180, 3600)).toBe(1800);
    expect(fitListTimeout(3600, 180, 3600)).toBe(3600);
  });

  it("re-clamps a frozen timeout the market has since been lowered below", () => {
    expect(fitListTimeout(3600, 180, 1800)).toBe(1800);
  });
});
