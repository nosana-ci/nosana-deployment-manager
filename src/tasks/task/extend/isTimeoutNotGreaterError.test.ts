import { describe, it, expect } from "vitest";

import { isTimeoutNotGreaterError } from "./isTimeoutNotGreaterError.js";

describe("isTimeoutNotGreaterError", () => {
  it("recognises JobTimeoutNotGreater errors", () => {
    expect(isTimeoutNotGreaterError('{"Custom":6009}')).toBe(true);
    expect(isTimeoutNotGreaterError("Error Code: JobTimeoutNotGreater")).toBe(true);
    expect(isTimeoutNotGreaterError("custom program error: 0x1779")).toBe(true);
    expect(isTimeoutNotGreaterError("Network timeout")).toBe(false);
  });
});
