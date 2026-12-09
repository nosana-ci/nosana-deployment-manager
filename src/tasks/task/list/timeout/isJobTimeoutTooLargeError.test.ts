import { describe, it, expect } from "vitest";

import { isJobTimeoutTooLargeError } from "./isJobTimeoutTooLargeError.js";

describe("isJobTimeoutTooLargeError", () => {
  it("recognises the program's error however the send path reports it", () => {
    expect(isJobTimeoutTooLargeError("Transaction simulation failed: custom program error: 0x1788")).toBe(true);
    expect(isJobTimeoutTooLargeError("AnchorError occurred. Error Code: JobTimeoutTooLarge. Error Number: 6024.")).toBe(true);
    expect(isJobTimeoutTooLargeError('{"InstructionError":[0,{"Custom":6024}]}')).toBe(true);
  });

  it("does not match other program errors", () => {
    expect(isJobTimeoutTooLargeError("custom program error: 0x1779 (JobTimeoutNotGreater)")).toBe(false);
  });
});
