import { expect } from 'vitest';
import { Deployment } from '@nosana/api';
import { address, DeploymentStatus, DeploymentStrategy, JobState } from '@nosana/kit';
import { createMarket } from '@nosana/scenario';

import { deployerClient } from '../../setup.js';
import { createState, createFlow } from '../../utils/index.js';
import {
  checkAllJobsStopped,
  checkDeploymentJobs,
  checkNoDeploymentEvent,
  checkSufficientVaultBalance,
  createDeployment,
  joinMarketQueue,
  setMarketJobTimeout,
  startDeployment,
  stopDeployment,
  waitForDeploymentStatus,
  waitForJobState,
  waitForJobTimeout,
} from '../../common/index.js';

const MARKET_JOB_TIMEOUT = 180;
const LOWERED_JOB_TIMEOUT = 90;
const DEPLOYMENT_MINUTES = 6;

// A 6-minute SIMPLE deployment on a market that allows 3 minutes a period is
// listed for 3 and extended. The market authority then lowers the market to
// 90 seconds: the program caps every later extend to the new period, and the
// deployment manager's market cache may still hold the old one. The job must
// still reach exactly its 6 minutes, and a new LIST on the lowered market must
// land.
createFlow('Lowered Mid-Run', (step) => {
  const market = createState<string>();
  const deployment = createState<Deployment>();
  const firstJob = createState<string>();
  const nextDeployment = createState<Deployment>();

  step(`open a market with a ${MARKET_JOB_TIMEOUT}s jobTimeout`, async () => {
    market.set((await createMarket({ jobTimeout: MARKET_JOB_TIMEOUT }, deployerClient)).toString());
  });

  step('creates SIMPLE deployment longer than one market period', async () => createDeployment(deployment, {
    name: 'Scenario testing: market-timeout > lowered mid-run',
    strategy: DeploymentStrategy.SIMPLE,
    market: market.get(),
    timeout: DEPLOYMENT_MINUTES,
  })());

  step('check vault has sufficient funds', checkSufficientVaultBalance(deployment));

  step('join market queue', joinMarketQueue(() => market.get()));

  step('start deployment', startDeployment(deployment));

  step('wait for deployment to be running', waitForDeploymentStatus(deployment, { expectedStatus: DeploymentStatus.RUNNING }));

  step('wait for the job to be posted', checkDeploymentJobs(
    deployment,
    { expectedJobsCount: 1 },
    ({ jobs }) => firstJob.set(jobs[0].job)
  ));

  step('wait for the job to be running', waitForJobState(firstJob, { expectedState: JobState.RUNNING }));

  step('extended past one market period', waitForJobTimeout(firstJob, { reach: MARKET_JOB_TIMEOUT + 1, within: 3 * 60 }));

  step(`market authority lowers jobTimeout to ${LOWERED_JOB_TIMEOUT}s`, setMarketJobTimeout(() => market.get(), LOWERED_JOB_TIMEOUT));

  step('the job still reaches the deployment timeout', waitForJobTimeout(firstJob, {
    reach: DEPLOYMENT_MINUTES * 60,
    within: 5 * 60,
  }));

  step('and never runs past it', async () => {
    const job = await deployerClient.jobs.get(address(firstJob.get()));
    expect(Number(job.timeout)).toBe(DEPLOYMENT_MINUTES * 60);
  });

  step('stop deployment', stopDeployment(deployment));

  step('wait for deployment to be stopped', waitForDeploymentStatus(deployment, { expectedStatus: DeploymentStatus.STOPPED }));

  step('check all jobs are stopped', checkAllJobsStopped(deployment));

  step('creates a second deployment on the lowered market', async () => createDeployment(nextDeployment, {
    name: 'Scenario testing: market-timeout > list on a lowered market',
    strategy: DeploymentStrategy.SIMPLE,
    market: market.get(),
    timeout: DEPLOYMENT_MINUTES,
  })());

  step('join market queue again', joinMarketQueue(() => market.get()));

  step('start second deployment', startDeployment(nextDeployment));

  step('its LIST lands on the lowered market', checkDeploymentJobs(nextDeployment, { expectedJobsCount: 1 }));

  step('its LIST was never refused for its timeout', checkNoDeploymentEvent(nextDeployment, 'JOB_LIST_ERROR'));

  step('stop second deployment', stopDeployment(nextDeployment));
});
