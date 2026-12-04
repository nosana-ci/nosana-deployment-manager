import { afterEach, describe, expect, it } from "vitest";

import { getUserLoginMessage } from "./userLoginMessage.js";

describe("getUserLoginMessage", () => {
  const original = process.env.USER_LOGIN_MESSAGE;

  afterEach(() => {
    process.env.USER_LOGIN_MESSAGE = original;
  });

  it("returns the configured message", () => {
    process.env.USER_LOGIN_MESSAGE = "Sign in";
    expect(getUserLoginMessage()).toBe("Sign in");
  });

  it.each([undefined, ""])("refuses to start without a message (%j)", (value) => {
    if (value === undefined) delete process.env.USER_LOGIN_MESSAGE;
    else process.env.USER_LOGIN_MESSAGE = value;
    expect(() => getUserLoginMessage()).toThrow("USER_LOGIN_MESSAGE is required");
  });
});
