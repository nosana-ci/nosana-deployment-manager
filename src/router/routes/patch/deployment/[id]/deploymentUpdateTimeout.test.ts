import { describe, it, expect, vi, beforeEach } from "vitest";

import { DeploymentStrategy, type DeploymentDocument } from "../../../../../types/index.js";
import { ErrorMessages } from "../../../../../errors/index.js";
import { deploymentUpdateTimeoutHandler } from "./deploymentUpdateTimeout.js";

async function callHandler(deployment: Partial<DeploymentDocument>, timeout: number | null) {
  const updateOne = vi.fn().mockResolvedValue({ acknowledged: true });
  let statusCode = 0;
  let body: unknown;

  const req = {
    body: { timeout },
    params: { deployment: deployment.id ?? "dep-1" },
    headers: { "x-user-id": "owner-1" },
  };
  const res = {
    locals: {
      db: { deployments: { updateOne } },
      deployment: { id: "dep-1", owner: "owner-1", rotation_time: 20, ...deployment },
    },
    log: { error: vi.fn() },
    status(code: number) {
      statusCode = code;
      return this;
    },
    send(payload: unknown) {
      body = payload;
      return this;
    },
  };

  await deploymentUpdateTimeoutHandler.call({} as never, req as never, res as never);
  return { statusCode, body, updateOne };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("deploymentUpdateTimeoutHandler", () => {
  it("unsets timeout with $unset when null is passed for INFINITE or SIMPLE-EXTEND", async () => {
    for (const strategy of [DeploymentStrategy.INFINITE, DeploymentStrategy["SIMPLE-EXTEND"]]) {
      const { statusCode, body, updateOne } = await callHandler({ strategy, timeout: 120 }, null);

      expect(statusCode).toBe(200);
      expect(body).toEqual({ timeout: null, updated_at: expect.any(String) });
      expect(updateOne).toHaveBeenCalledWith(
        { id: { $eq: "dep-1" }, owner: { $eq: "owner-1" }, timeout: { $exists: true } },
        { $unset: { timeout: "" }, $set: { updated_at: expect.any(Date) } }
      );
    }
  });

  it("rejects null timeout for SIMPLE and SCHEDULED deployments", async () => {
    for (const strategy of [DeploymentStrategy.SIMPLE, DeploymentStrategy.SCHEDULED]) {
      const { statusCode, body, updateOne } = await callHandler({ strategy, timeout: 60 }, null);

      expect(statusCode).toBe(400);
      expect(body).toEqual({ error: ErrorMessages.deployments.TIMEOUT_REQUIRED });
      expect(updateOne).not.toHaveBeenCalled();
    }
  });

  it("enforces minimum 60m and rotation_time constraint on INFINITE numeric updates", async () => {
    const tooShort = await callHandler({ strategy: DeploymentStrategy.INFINITE, rotation_time: 20 }, 30);
    expect(tooShort.statusCode).toBe(400);
    expect(tooShort.body).toEqual({ error: ErrorMessages.deployments.INVALID_TIMEOUT });

    const badRotation = await callHandler({ strategy: DeploymentStrategy.INFINITE, rotation_time: 55 }, 60);
    expect(badRotation.statusCode).toBe(400);
    expect(badRotation.body).toEqual({ error: ErrorMessages.deployments.INVALID_ROTATION_TIME });
  });

  it("sets a valid numeric timeout", async () => {
    const { statusCode, body, updateOne } = await callHandler(
      { strategy: DeploymentStrategy.INFINITE, rotation_time: 20 },
      180
    );

    expect(statusCode).toBe(200);
    expect(body).toEqual({ timeout: 180, updated_at: expect.any(String) });
    expect(updateOne).toHaveBeenCalledWith(
      { id: { $eq: "dep-1" }, owner: { $eq: "owner-1" }, timeout: { $ne: 180 } },
      { $set: { timeout: 180, updated_at: expect.any(Date) } }
    );
  });
});
