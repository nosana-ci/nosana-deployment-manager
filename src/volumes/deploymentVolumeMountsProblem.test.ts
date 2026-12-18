import { describe, it, expect } from "vitest";
import type { JobDefinition } from "@nosana/kit";

import { ErrorMessages } from "../errors/index.js";
import { deploymentVolumeMountsProblem } from "./deploymentVolumeMountsProblem.js";

const DEFINITION = {
  version: "0.1",
  ops: [
    {
      type: "container/run",
      id: "trainer",
      args: { image: "img", volumes: [{ name: "cache", dest: "/home/cache" }] },
    },
    { type: "container/run", id: "evaluator", args: { image: "img" } },
  ],
} as unknown as JobDefinition;

describe("deploymentVolumeMountsProblem", () => {
  it("accepts volumes at distinct paths", () => {
    expect(
      deploymentVolumeMountsProblem(DEFINITION, [
        { name: "datasets" },
        { name: "models", ops: [{ id: "trainer", target: "/home/models" }] },
      ])
    ).toBeNull();
  });

  it("refuses a target on, over or under one of the definition's own volumes", () => {
    expect(
      deploymentVolumeMountsProblem(DEFINITION, [{ name: "home", ops: [{ id: "trainer", target: "/home" }] }])
    ).toBe('Volume "home" at "/home" overlaps volume "cache" at "/home/cache" in operation "trainer".');
  });

  it("refuses two deployment volumes that overlap in one operation", () => {
    expect(
      deploymentVolumeMountsProblem(DEFINITION, [
        { name: "a", ops: [{ id: "evaluator", target: "/srv/data" }] },
        { name: "b", ops: [{ id: "evaluator", target: "/srv/data" }] },
      ])
    ).toContain('in operation "evaluator"');
  });

  it("lets the same path be used in different operations", () => {
    expect(
      deploymentVolumeMountsProblem(DEFINITION, [
        { name: "a", ops: [{ id: "trainer", target: "/srv/data" }] },
        { name: "b", ops: [{ id: "evaluator", target: "/srv/data" }] },
      ])
    ).toBeNull();
  });

  it("refuses more volumes than a job takes", () => {
    const entries = Array.from({ length: 11 }, (_, index) => ({ name: `volume-${index}`, ops: [{ id: "trainer", target: `/volume-${index}` }] }));
    expect(deploymentVolumeMountsProblem(DEFINITION, entries)).toBe(
      ErrorMessages.deployments.VOLUME_LIMIT_REACHED
    );
    expect(deploymentVolumeMountsProblem(DEFINITION, entries.slice(1))).toBeNull();
  });

  it("refuses a deployment volume named like a volume of another type the definition declares", () => {
    const withLocal = { ...DEFINITION, volumes: { cache: { type: "local" } } } as unknown as JobDefinition;
    expect(
      deploymentVolumeMountsProblem(withLocal, [{ name: "cache", ops: [{ id: "evaluator", target: "/srv/cache" }] }])
    ).toBe('Volume "cache" is already declared in the job definition as a volume of another type.');
  });

  it("refuses mounting a volume into an operation whose definition already mounts it", () => {
    expect(
      deploymentVolumeMountsProblem(DEFINITION, [{ name: "cache", ops: [{ id: "trainer", target: "/srv/cache" }] }])
    ).toBe('Operation "trainer" already mounts volume "cache" in its job definition.');
  });
});
