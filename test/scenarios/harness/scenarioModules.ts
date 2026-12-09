import type { Scenario } from "./scenario.js";

/**
 * The scenario the current test runs. `vi.mock` factories are built once per
 * test file, so the stand-in modules below look the scenario up at call time
 * instead of capturing one.
 */
export const activeScenario: { current?: Scenario } = {};

function scenario(): Scenario {
  if (!activeScenario.current) throw new Error("No scenario is running: call createScenario() first");
  return activeScenario.current;
}

/** A repository (`TasksRepository`, …) bound to the running scenario's database on each access. */
function repositoryOf(name: string) {
  return new Proxy({}, { get: (_target, property) => Reflect.get(scenario().database.repository(name), property) });
}

/** Stands in for `src/kit/index.js`: the chain is the simulated jobs program. */
export const kitModule = {
  getKit: () => scenario().chain.kit,
};

/** Stands in for `src/repositories/index.js`: every collection is in memory. */
export const repositoriesModule = {
  getRepository: (name: string) => scenario().database.repository(name),
  DeploymentsRepository: repositoryOf("deployments"),
  EventsRepository: repositoryOf("events"),
  JobsRepository: repositoryOf("jobs"),
  TasksRepository: repositoryOf("tasks"),
  RevisionsRepository: repositoryOf("revisions"),
};

/** Stands in for `src/vault/decrypt.js`: an API-key vault's key starts with `nos_`. */
export const decryptModule = {
  decryptWithKey: () => (scenario().vault === "api-key" ? "nos_scenario_api_key" : "scenario-secret-key"),
};

/** Replaces `VaultWorker` in `src/worker/Worker.js` with the fake signer. */
export function VaultWorker(path: string, options: Parameters<Scenario["createWorker"]>[1]) {
  return scenario().createWorker(path, options);
}
