import { getAddressDecoder } from "@solana/addresses";
import { JobState as KitJobState } from "@nosana/kit";

/** One extend the program applied: what the deployment manager asked for and what the program granted. */
export type AppliedExtend = {
  at: number;
  requestedTimeout: number;
  grantedTimeout: number;
  /** The program's cap at that moment: `worked + market.jobTimeout`. */
  cap: number;
};

export type SimulatedJob = {
  address: string;
  market: string;
  state: KitJobState;
  /** The run's start (`run.time`), 0 until a node claims the job. */
  timeStart: number;
  /** Total seconds the job may run from `timeStart`. */
  timeout: number;
  /** When the job reached the end of its timeout, if it has. */
  endedAt?: number;
  extensionRejected: boolean;
  listedTimeout: number;
  extends: AppliedExtend[];
};

/** One thing that happened on-chain, for the scenario timeline. */
export type ChainEvent = { at: number; text: string };

export type SimulatedChain = ReturnType<typeof createSimulatedChain>;

/** Error codes of the jobs program, as a failed simulation reports them. */
const PROGRAM_ERRORS = {
  JobTimeoutNotGreater: { code: 6009, message: "The job timeout should be larger than the current one" },
  JobTimeoutTooLarge: { code: 6024, message: "The job timeout exceeds the market's job timeout" },
  JobExtensionRejected: { code: 6025, message: "The node rejected further extensions" },
  JobInWrongState: { code: 6005, message: "This job does not have the right status" },
} as const;

/**
 * An in-memory model of the Nosana jobs program's timeout rules (the
 * `job-extension-periods` program): LIST takes at most the market's
 * `jobTimeout`; EXTEND grants `min(requested, worked + market.jobTimeout)` and
 * fails unless that grows the job. A job's node stops it at the end of its
 * timeout, and runs a new definition sent to it while the job runs (off-chain,
 * so it changes nothing the program holds). Time is `Date.now()`, which the
 * scenarios drive with fake timers.
 */
export function createSimulatedChain() {
  const markets = new Map<string, { jobTimeout: number }>();
  const jobs = new Map<string, SimulatedJob>();
  const labels = new Map<string, string>();
  const history: ChainEvent[] = [];
  /** How many more definition updates each job's node turns away as busy. */
  const busyNodes = new Map<string, number>();

  const now = () => Math.floor(Date.now() / 1000);

  // Random, so no two scenarios share a market in the process-wide market-timeout cache.
  const newAddress = (): string => getAddressDecoder().decode(crypto.getRandomValues(new Uint8Array(32)));

  const record = (text: string) => history.push({ at: now(), text });
  const label = (address: string) => labels.get(address) ?? address;

  const fail = (name: keyof typeof PROGRAM_ERRORS, attempt: string): never => {
    const { code, message } = PROGRAM_ERRORS[name];
    record(`${attempt} rejected: ${name}`);
    throw new Error(
      `Transaction simulation failed: Error processing Instruction 0: custom program error: 0x${code.toString(16)} ` +
        `(Program log: AnchorError occurred. Error Code: ${name}. Error Number: ${code}. Error Message: ${message}.)`
    );
  };

  /** End every running job whose timeout has passed, as its node would. */
  const settle = () => {
    for (const job of jobs.values()) {
      if (job.state === KitJobState.RUNNING && now() >= job.timeStart + job.timeout) {
        job.state = KitJobState.COMPLETED;
        job.endedAt = job.timeStart + job.timeout;
        history.push({ at: job.endedAt, text: `${label(job.address)} ran out after ${minutes(job.timeout)}` });
      }
    }
  };

  const requireJob = (address: string): SimulatedJob => {
    const job = jobs.get(address);
    if (!job) throw new Error(`Unknown job ${address}`);
    return job;
  };

  const requireMarket = (address: string) => {
    const market = markets.get(address);
    if (!market) throw new Error(`Unknown market ${address}`);
    return market;
  };

  return {
    openMarket(jobTimeout: number): string {
      const address = newAddress();
      markets.set(address, { jobTimeout });
      return address;
    },

    /** The market authority's `update`: every later instruction sees the new `jobTimeout`. */
    setMarketJobTimeout(market: string, jobTimeout: number): void {
      requireMarket(market).jobTimeout = jobTimeout;
      record(`market jobTimeout set to ${minutes(jobTimeout)}`);
    },

    marketJobTimeout(market: string): number {
      return requireMarket(market).jobTimeout;
    },

    list(market: string, timeout: number): string {
      const marketTimeout = requireMarket(market).jobTimeout;
      if (timeout > marketTimeout) {
        fail("JobTimeoutTooLarge", `LIST for ${minutes(timeout)} (market allows ${minutes(marketTimeout)})`);
      }
      const address = newAddress();
      labels.set(address, `job#${labels.size + 1}`);
      record(`LIST ${label(address)} for ${minutes(timeout)}`);
      jobs.set(address, {
        address,
        market,
        state: KitJobState.QUEUED,
        timeStart: 0,
        timeout,
        extensionRejected: false,
        listedTimeout: timeout,
        extends: [],
      });
      return address;
    },

    /** A node claims the job: its run starts now. */
    claim(address: string): void {
      const job = requireJob(address);
      job.state = KitJobState.RUNNING;
      job.timeStart = now();
      record(`${label(address)} starts running`);
    },

    extend(address: string, requestedTimeout: number): void {
      settle();
      const job = requireJob(address);
      const attempt = `EXTEND ${label(address)} to ${minutes(requestedTimeout)}`;
      if (job.state !== KitJobState.RUNNING) fail("JobInWrongState", attempt);
      if (job.extensionRejected) fail("JobExtensionRejected", attempt);

      const worked = Math.min(now() - job.timeStart, job.timeout);
      const cap = worked + requireMarket(job.market).jobTimeout;
      const grantedTimeout = Math.min(requestedTimeout, cap);
      if (grantedTimeout <= job.timeout) fail("JobTimeoutNotGreater", attempt);

      record(
        `EXTEND ${label(address)} ${minutes(job.timeout)} -> ${minutes(grantedTimeout)}` +
          (grantedTimeout < requestedTimeout ? ` (asked ${minutes(requestedTimeout)}, program capped it)` : "")
      );
      job.timeout = grantedTimeout;
      job.extends.push({ at: now(), requestedTimeout, grantedTimeout, cap });
    },

    /**
     * The node API's `setDefinition`: a running job's node swaps in the new
     * definition, or turns it away as the node does (409) while busy.
     */
    setDefinition(address: string, image: string): void {
      settle();
      const job = requireJob(address);
      const busy = busyNodes.get(address) ?? 0;
      if (job.state !== KitJobState.RUNNING) throw new Error(`409 ${label(address)} is not running`);
      if (busy > 0) {
        busyNodes.set(address, busy - 1);
        record(`node of ${label(address)} busy, turns away ${image}`);
        throw new Error("409 Conflict: an update is already in progress");
      }
      record(`node of ${label(address)} now runs ${image}, in place`);
    },

    /** The job's node turns away the next `times` definition updates. */
    busyNode(address: string, times: number): void {
      busyNodes.set(address, times);
    },

    job(address: string): SimulatedJob {
      settle();
      return requireJob(address);
    },

    jobs(): SimulatedJob[] {
      settle();
      return [...jobs.values()];
    },

    /** What happened on-chain, in order. */
    history(): ChainEvent[] {
      settle();
      return [...history].sort((a, b) => a.at - b.at);
    },

    /** The slice of the kit the deployment manager reads the chain through. */
    kit: {
      jobs: {
        get: async (address: string) => {
          settle();
          const job = requireJob(String(address));
          return {
            address: job.address,
            market: job.market,
            state: job.state,
            timeStart: job.timeStart,
            timeout: job.timeout,
            extensionRejected: job.extensionRejected,
            node: "11111111111111111111111111111111",
          };
        },
        market: async (address: string) => ({ jobTimeout: requireMarket(String(address)).jobTimeout }),
      },
    },
  };
}

/** Seconds as whole minutes, or minutes and seconds. */
export function minutes(seconds: number): string {
  const whole = Math.floor(seconds / 60);
  return seconds % 60 === 0 ? `${whole}m` : `${whole}m${seconds % 60}s`;
}
