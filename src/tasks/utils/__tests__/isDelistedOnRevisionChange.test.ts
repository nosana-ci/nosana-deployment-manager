import { describe, it, expect } from "vitest";

import { isDelistedOnRevisionChange } from "../isDelistedOnRevisionChange.js";

const publicDeployment = { confidential: false, active_revision: 2 };

describe("isDelistedOnRevisionChange", () => {
  it("delists a job no node has started, of an older revision, on a public deployment", () => {
    expect(isDelistedOnRevisionChange({ revision: 1, time_start: 0 }, publicDeployment)).toBe(true);
  });

  it("keeps a job a node has started: it is updated in place", () => {
    expect(isDelistedOnRevisionChange({ revision: 1, time_start: 1_700_000_000 }, publicDeployment)).toBe(false);
  });

  it("keeps a job of the active revision", () => {
    expect(isDelistedOnRevisionChange({ revision: 2, time_start: 0 }, publicDeployment)).toBe(false);
  });

  it("keeps every job of a confidential deployment: it fetches the active revision when it starts", () => {
    expect(isDelistedOnRevisionChange({ revision: 1, time_start: 0 }, { ...publicDeployment, confidential: true })).toBe(false);
  });
});
