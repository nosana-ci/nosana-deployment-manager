import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Db } from 'mongodb';

import { deploymentRevisionUpdate } from '../deploymentRevisionUpdate.js';
import { DeploymentStatus, DeploymentStrategy, TaskType, type DeploymentDocument } from '../../../types/index.js';

import { scheduleTask } from '../../../tasks/scheduleTask.js';
import { unfreezeListRevisions } from '../../../tasks/task/list/unfreezeListRevisions.js';

vi.mock('../../../tasks/scheduleTask.js', () => ({
  scheduleTask: vi.fn(),
}));
vi.mock('../../../tasks/task/list/unfreezeListRevisions.js', () => ({
  unfreezeListRevisions: vi.fn(),
}));

const db = {} as Db;

const deployment = (over: Record<string, unknown> = {}) =>
  ({
    id: 'dep-1',
    status: DeploymentStatus.RUNNING,
    strategy: DeploymentStrategy.SIMPLE,
    confidential: false,
    active_revision: 3,
    ...over,
  }) as unknown as DeploymentDocument;

const [, handler, options] = deploymentRevisionUpdate;

describe('deploymentRevisionUpdate', () => {
  beforeEach(() => {
    vi.mocked(scheduleTask).mockReset().mockResolvedValue(true);
    vi.mocked(unfreezeListRevisions).mockReset().mockResolvedValue(undefined);
  });

  it('updates the running jobs in place and delists the queued jobs of a public deployment', async () => {
    await handler(deployment(), db);

    expect(scheduleTask).toHaveBeenNthCalledWith(1, db, TaskType.UPDATE, 'dep-1', DeploymentStatus.RUNNING, expect.any(Date), {
      reason: 'revision',
      idempotent: true,
    });
    expect(scheduleTask).toHaveBeenNthCalledWith(2, db, TaskType.STOP, 'dep-1', DeploymentStatus.RUNNING, expect.any(Date), {
      active_revision: 3,
      reason: 'revision',
      idempotent: true,
    });
    expect(scheduleTask).toHaveBeenCalledTimes(2);
  });

  it('delists nothing of a confidential deployment: its queued jobs are served the new definition when they start', async () => {
    await handler(deployment({ confidential: true }), db);

    expect(scheduleTask).toHaveBeenCalledOnce();
    expect(scheduleTask).toHaveBeenCalledWith(db, TaskType.UPDATE, 'dep-1', DeploymentStatus.RUNNING, expect.any(Date), {
      reason: 'revision',
      idempotent: true,
    });
  });

  it("leaves the schedule alone: a SCHEDULED deployment's next firing is not touched", async () => {
    await handler(deployment({ strategy: DeploymentStrategy.SCHEDULED, schedule: '*/5 * * * *' }), db);

    expect(scheduleTask).not.toHaveBeenCalledWith(db, TaskType.LIST, expect.anything(), expect.anything(), expect.anything(), expect.anything());
  });

  it('lets the LISTs that sent nothing list the new revision', async () => {
    await handler(deployment(), db);

    expect(unfreezeListRevisions).toHaveBeenCalledWith('dep-1', 3);
  });

  it('schedules whatever the status: a stopped deployment drops the tasks when they come due', async () => {
    await handler(deployment({ status: DeploymentStatus.STOPPED }), db);

    expect(scheduleTask).toHaveBeenCalledTimes(2);
    expect(options?.filters).toEqual({ status: { $ne: DeploymentStatus.DRAFT } });
  });
});
