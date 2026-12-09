# test

Tests that span more than one module. Unit tests sit next to the code they cover
in `src/`; the end-to-end flows against a real validator and the deployment
manager in Docker live in `testing/scenario/`.

## scenarios/

Deterministic, in-process scenarios: one deployment run end to end, with the real
task runners, scheduling, retries, account listeners and revision changes, and
only the edges replaced:

- the Nosana jobs program, by an in-memory model of its timeout rules
  (`harness/simulatedChain.ts`): LIST up to the market's `jobTimeout`, EXTEND
  capped at `worked + jobTimeout`, the program's errors as a failed simulation
  reports them;
- MongoDB, by an in-memory database (`harness/memoryDatabase.ts`) that throws on
  any operator it does not support;
- each job's node, by the same model: it runs a new definition sent to it
  while the job runs, or turns it away while busy (`busyNode`);
- the worker threads, by a fake that sends to the simulated chain and nodes
  (`harness/fakeSignerWorker.ts`), for a self-custody or an API-key vault.

Time is a fake clock that only moves when a scenario advances it, so a run of
hours takes milliseconds. Each scenario asserts a timeline of what happened on
the chain and in the deployment manager, as an inline snapshot.

They run with the unit tests (`npm test`).

### How to add one

1. Start the test file with the four `vi.mock` lines every scenario file has:
   they route the kit, repositories, vault decryption and worker thread to the
   harness.
2. `createScenario({ strategy, timeout, marketJobTimeout, vault })`, then
   `start()` and `runFor(seconds)` / `runUntil("h:mm:ss")`. Change the chain
   mid-run with `scenario.chain` (for example `setMarketJobTimeout`), and the
   deployment with `changeRevision()`.
3. Assert on `scenario.timeline()` and on `scenario.chain.jobs()`, the
   deployment's status and its events. Write the snapshot with
   `npx vitest run test/scenarios -u` and read it before keeping it.

A task type or outcome the harness does not simulate throws, as does an
unsupported database operator: extend the harness rather than work around it.

## Localnet probes

`send-error-probe.test.ts` checks the send-error classifier against what a real
local validator returns. It runs only with `RPC_PROBE=true` and the validator up
(`npm run localnet:up`); otherwise it is skipped.
