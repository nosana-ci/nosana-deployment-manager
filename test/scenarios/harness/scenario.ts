import { vi } from "vitest";
import { JobState as KitJobState } from "@nosana/kit";
import type { WithId } from "mongodb";

import { getConfig } from "../../../src/config/index.js";
import { getMarketJobTimeout } from "../../../src/kit/marketTimeout.js";
import { convertJobState } from "../../../src/listeners/accounts/helpers/index.js";
import { deploymentRevisionUpdate } from "../../../src/strategies/all/deploymentRevisionUpdate.js";
import { jobRunningExtendUpdate } from "../../../src/strategies/all/jobRunningExtendUpdate.js";
import { jobRunningOutdatedRevisionUpdate } from "../../../src/strategies/all/jobRunningOutdatedRevisionUpdate.js";
import { scheduleTask } from "../../../src/tasks/scheduleTask.js";
import { abandonInflightExhausted, rescheduleInflight } from "../../../src/tasks/queue/transitions/transitions.js";
import { runExtendTask } from "../../../src/tasks/task/extend/run.js";
import { runListTask } from "../../../src/tasks/task/list/run.js";
import { runStopTask } from "../../../src/tasks/task/stop/run.js";
import { runSyncVolumesTask } from "../../../src/tasks/task/syncVolumes/run.js";
import { runUpdateTask } from "../../../src/tasks/task/update/run.js";
import {
  ACTIVE_JOB_STATES,
  type DeploymentDocument,
  DeploymentStatus,
  type DeploymentStrategy,
  type JobsDocument,
  type OutstandingTasksDocument,
  type TaskDocument,
  TaskStatus,
  TaskType,
} from "../../../src/types/index.js";

import { createFakeSignerWorker, type VaultKind } from "./fakeSignerWorker.js";
import { createMemoryDatabase } from "./memoryDatabase.js";
import { activeScenario } from "./scenarioModules.js";
import { createSimulatedChain, minutes } from "./simulatedChain.js";

export type ScenarioOptions = {
  strategy: DeploymentStrategy;
  /** The deployment's timeout in minutes; omitted for an open-ended deployment. */
  timeout?: number;
  /** INFINITE only: minutes before the timeout that a replacement is listed. */
  rotationTime?: number;
  /** The market's on-chain `jobTimeout`, in seconds. */
  marketJobTimeout: number;
  vault?: VaultKind;
};

export type Scenario = ReturnType<typeof createScenario>;

const DEPLOYMENT_ID = "scenario-deployment";
const CONSUMER_ID = "scenario-consumer";
/** A guard against a scenario that never settles: far more task runs than any scenario needs. */
const MAX_TASK_RUNS = 500;

/** The runners of the task types the scenarios simulate. */
const RUNNERS = {
  [TaskType.LIST]: runListTask,
  [TaskType.EXTEND]: runExtendTask,
  [TaskType.UPDATE]: runUpdateTask,
  [TaskType.STOP]: runStopTask,
  [TaskType.SYNC_VOLUMES]: runSyncVolumesTask,
};

/**
 * One deployment run end to end against the simulated jobs program: the real
 * LIST and EXTEND runners, scheduling, wanted-checks and listeners, with the
 * chain, MongoDB and the signer worker thread replaced. Time only moves when
 * the scenario advances it, so every run is deterministic.
 *
 * Between task runs it plays the parts outside the deployment manager: a node
 * claims each listed job at once, and the account listener records job state
 * changes (firing the job listeners every strategy has when a job starts running).
 */
export function createScenario(options: ScenarioOptions) {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-03-01T12:00:00Z") });
  const startedAt = Date.now();

  const chain = createSimulatedChain();
  const database = createMemoryDatabase();
  const market = chain.openMarket(options.marketJobTimeout);
  const tasks = database.collection("tasks");
  const jobs = database.collection("jobs");
  const deployments = database.collection("deployments");
  const revisions = database.collection("revisions");
  const taskLog: { at: number; text: string }[] = [];
  const vault: VaultKind = options.vault ?? "self-custody";

  const scenario = {
    chain,
    database,
    market,
    vault,
    createWorker: createFakeSignerWorker(chain, vault),

    /** Insert the RUNNING deployment and queue its first LIST, as starting it does. */
    async start(): Promise<void> {
      await addRevision(1);
      await deployments.insertOne({
        id: DEPLOYMENT_ID,
        owner: "scenario-owner",
        name: "scenario",
        status: DeploymentStatus.RUNNING,
        strategy: options.strategy,
        ...(options.timeout !== undefined && { timeout: options.timeout }),
        ...(options.rotationTime !== undefined && { rotation_time: options.rotationTime }),
        replicas: 1,
        market,
        requirements: null,
        active_revision: 1,
        confidential: false,
        vault: "scenario-vault",
        created_at: new Date(),
        updated_at: new Date(),
      });
      await scheduleTask(database.db, TaskType.LIST, DEPLOYMENT_ID, DeploymentStatus.RUNNING, new Date());
    },

    /** Create the next revision and make it the active one, as the update-active-revision route does. */
    async changeRevision(): Promise<void> {
      const revision = (await revisions.countDocuments({ deployment: DEPLOYMENT_ID })) + 1;
      await addRevision(revision);
      await deployments.updateOne({ id: DEPLOYMENT_ID }, { $set: { active_revision: revision } });
      taskLog.push({ at: nowSeconds(), text: `revision ${revision} made active` });
      const deployment = await deployments.findOne({ id: DEPLOYMENT_ID });
      await deploymentRevisionUpdate[1](deployment as unknown as DeploymentDocument, database.db);
    },

    /** The revision each of the deployment's jobs runs, by its chain label. */
    async jobRevisions(): Promise<number[]> {
      return (await jobs.find({ deployment: DEPLOYMENT_ID }).toArray()).map(({ revision }) => revision as number);
    },

    /** Run every task that falls due in the next `seconds`, then move the clock to its end. */
    async runFor(seconds: number): Promise<void> {
      const until = Date.now() + seconds * 1000;
      for (let runs = 0; ; runs++) {
        if (runs >= MAX_TASK_RUNS) throw new Error(`Scenario ran ${MAX_TASK_RUNS} tasks without settling`);
        await syncJobs();
        const [next] = await tasks.find({ status: TaskStatus.PENDING, due_at: { $lte: new Date(until) } })
          .sort({ due_at: 1 })
          .toArray();
        if (!next) break;
        vi.setSystemTime(Math.max(Date.now(), (next.due_at as Date).getTime()));
        await syncJobs();
        await runTask(next as WithId<TaskDocument>);
      }
      vi.setSystemTime(until);
      await syncJobs();
    },

    /** Run every task that falls due up to `h:mm:ss` since the start. */
    async runUntil(time: string): Promise<void> {
      const [h, m, s] = time.split(":").map(Number);
      await scenario.runFor(h * 3600 + m * 60 + s - scenario.elapsed());
    },

    /**
     * Another deployment on this market reads its timeout now, so the manager's
     * cache holds today's value for the next minute whatever the chain does.
     */
    async warmMarketCache(): Promise<void> {
      await getMarketJobTimeout(market);
    },

    async deploymentStatus(): Promise<string | undefined> {
      return (await deployments.findOne({ id: DEPLOYMENT_ID }))?.status as string;
    },

    async pendingTasks(): Promise<TaskDocument[]> {
      return (await tasks.find({ status: TaskStatus.PENDING }).toArray()) as unknown as TaskDocument[];
    },

    events(type: string): { message: string }[] {
      return database.collection("events").all().filter((event) => event.type === type) as { message: string }[];
    },

    /** Seconds since the scenario started. */
    elapsed: () => Math.floor((Date.now() - startedAt) / 1000),

    /** What happened, on-chain and in the deployment manager's task runs, by time since the start. */
    timeline(): string[] {
      const start = Math.floor(startedAt / 1000);
      return [...chain.history(), ...taskLog]
        .sort((a, b) => a.at - b.at)
        .map(({ at, text }) => `${clock(at - start)}  ${text}`);
    },
  };

  async function addRevision(revision: number): Promise<void> {
    await revisions.insertOne({
      deployment: DEPLOYMENT_ID,
      revision,
      ipfs_definition_hash: `QmRevision${revision}`,
      job_definition: { version: "0.1", type: "container", ops: [{ type: "container/run", id: "app", args: { image: `image:${revision}` } }] },
    });
  }

  /** A node claims every newly listed job, and the account listener records state changes. */
  async function syncJobs(): Promise<void> {
    for (const doc of (await jobs.find({ deployment: DEPLOYMENT_ID }).toArray()) as unknown as JobsDocument[]) {
      if (chain.job(doc.job).state === KitJobState.QUEUED) chain.claim(doc.job);
      const onchain = chain.job(doc.job);
      const state = convertJobState(onchain.state);
      if (state === doc.state) continue;

      const updated = { ...doc, state, time_start: onchain.timeStart };
      await jobs.updateOne({ job: doc.job }, { $set: { state, time_start: onchain.timeStart } });
      if (onchain.state !== KitJobState.RUNNING) continue;
      await jobRunningExtendUpdate[1](updated, database.db);
      await jobRunningOutdatedRevisionUpdate[1](updated, database.db);
    }
  }

  /** Claim, enrich and run one due task, then settle it the way the queue consumer does. */
  async function runTask(task: WithId<TaskDocument>): Promise<void> {
    const tasksRepository = database.repository("tasks");
    if ((task.inflight_retries ?? 0) >= getConfig().task_max_inflight_retries) {
      await abandonInflightExhausted(tasksRepository as never, database.collection("deployments") as never, task);
      taskLog.push({ at: nowSeconds(), text: `DM abandons ${task.task} after ${task.inflight_retries} retries` });
      return;
    }

    await tasks.updateOne(
      { _id: task._id },
      { $set: { status: TaskStatus.PROCESSING, claimed_by: CONSUMER_ID }, $inc: { attempts: 1 } }
    );
    const claimed = await enrich(task);
    const result = await RUNNERS[claimed.task](database.db, claimed, new AbortController().signal);
    const retryIn = result.outcome === "RETRY" ? ` (again in ${minutes(Math.round((result.retryAfterMs ?? 0) / 1000))})` : "";
    taskLog.push({ at: nowSeconds(), text: `DM ${claimed.task} task: ${result.outcome}${retryIn}` });

    if (result.outcome === "RETRY") await rescheduleInflight(tasks as never, task._id, CONSUMER_ID, result.retryAfterMs);
    else if (result.outcome === "COMPLETED" || result.outcome === "FAILED") await tasks.deleteOne({ _id: task._id });
    else throw new Error(`Scenario does not simulate a ${result.outcome} outcome`);
  }

  /** The claimed task with its deployment, jobs and revisions, as the queue consumer enriches it. */
  async function enrich(task: WithId<TaskDocument>): Promise<OutstandingTasksDocument> {
    const stored = await tasks.findOne({ _id: task._id });
    const deployment = await deployments.findOne({ id: DEPLOYMENT_ID });
    return {
      ...stored,
      deployment: { ...deployment, vault: { vault_key: "scenario-encrypted-key" } },
      jobs: await jobs.find({ deployment: DEPLOYMENT_ID, state: { $in: [...ACTIVE_JOB_STATES] } }).toArray(),
      revisions: await revisions.find({ deployment: DEPLOYMENT_ID }).toArray(),
    } as unknown as OutstandingTasksDocument;
  }

  activeScenario.current = scenario;
  return scenario;
}

const nowSeconds = () => Math.floor(Date.now() / 1000);

/** Seconds since the start as `h:mm:ss`. */
function clock(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}
