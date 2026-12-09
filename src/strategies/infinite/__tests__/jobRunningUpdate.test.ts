import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Db } from 'mongodb';

import { infiniteJobRunningUpdate } from '../jobRunningUpdate.js';
import { DeploymentStrategy, DeploymentStatus, JobState, TaskType, JobsDocumentFields, JobsDocument } from '../../../types/index.js';

import { scheduleTask } from '../../../tasks/scheduleTask.js';

vi.mock('../../../tasks/scheduleTask.js', () => ({
  scheduleTask: vi.fn()
}));

import { armStartupDeadline } from '../utils/armStartupDeadline.js';

vi.mock('../utils/armStartupDeadline.js', () => ({
  armStartupDeadline: vi.fn()
}));

import { OnEvent } from '../../../client/listener/types.js';

const mockNow = new Date('2025-12-02T16:00:00Z');
// The node started the job ten minutes before now, at 15:50.
const jobStartSeconds = Date.parse('2025-12-02T15:50:00Z') / 1000;
const testJobDeployment = 'job-deployment-123';
const testJob = 'job-123';

const testDeployment = 'deployment-123';
describe('infiniteJobRunningUpdate', () => {
  const mockFindOne = vi.fn();
  const mockCountDocuments = vi.fn();
  const mockDb = {
    collection: vi.fn().mockReturnValue({
      findOne: mockFindOne,
      countDocuments: mockCountDocuments,
      insertOne: vi.fn().mockImplementation(() => Promise.resolve({ acknowledged: true }))
    })
  } as unknown as Db;

  const mockJobDocument: JobsDocument = {
    job: testJob,
    deployment: testJobDeployment,
    market: 'market-123',
    node: 'node-123',
    tx: 'tx-123',
    state: JobState.RUNNING,
    time_start: jobStartSeconds,
    created_at: new Date(),
    updated_at: new Date(),
    revision: 1
  }

  const baseDeployment = {
    id: testDeployment,
    vault: 'vault-123',
    market: 'market-123',
    owner: 'owner-123',
    name: 'test-deployment',
    status: DeploymentStatus.RUNNING,
    replicas: 3,
    timeout: 3600,
    endpoints: [],
    active_revision: 1,
    confidential: false,
    created_at: mockNow,
    updated_at: mockNow,
  };

  const [eventType, handler, options] = infiniteJobRunningUpdate;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(mockNow);
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('listener configuration', () => {
    it('should be an update event', () => {
      expect(eventType).toBe(OnEvent.UPDATE);
    });

    it('should listen to state field changes', () => {
      expect(options?.fields).toEqual([JobsDocumentFields.STATE]);
    });

    it('should filter for RUNNING state', () => {
      expect(options?.filters).toEqual({ state: { $eq: JobState.RUNNING } });
    });
  });

  describe('startup deadline', () => {
    it('arms the deadline as soon as a node starts the job', async () => {
      mockFindOne.mockResolvedValue({
        ...baseDeployment,
        strategy: DeploymentStrategy.INFINITE,
        startup_timeout: 5,
      });
      mockCountDocuments.mockResolvedValue(3);

      await handler(mockJobDocument, mockDb);

      expect(armStartupDeadline).toHaveBeenCalledWith(
        mockDb,
        expect.objectContaining({ id: testDeployment, startup_timeout: 5 }),
        testJob,
      );
    });

    it('is not armed for a deployment that is no longer an active INFINITE one', async () => {
      mockFindOne.mockResolvedValue({ ...baseDeployment, strategy: DeploymentStrategy.SIMPLE });

      await handler(mockJobDocument, mockDb);

      expect(armStartupDeadline).not.toHaveBeenCalled();
    });
  });

  describe('early return cases', () => {
    it('should return early when deployment is not found', async () => {
      mockFindOne.mockResolvedValue(null);

      await handler(mockJobDocument, mockDb);

      expect(mockFindOne).toHaveBeenCalledWith({ id: testJobDeployment });
      expect(mockCountDocuments).not.toHaveBeenCalled();
      expect(scheduleTask).not.toHaveBeenCalled();
    });

    it('should return early when deployment strategy is not INFINITE', async () => {
      mockFindOne.mockResolvedValue({
        ...baseDeployment,
        strategy: DeploymentStrategy.SIMPLE
      });

      await handler(mockJobDocument, mockDb);

      expect(scheduleTask).not.toHaveBeenCalled();
    });

    it('should return early for SIMPLE-EXTEND strategy', async () => {
      mockFindOne.mockResolvedValue({
        ...baseDeployment,
        strategy: DeploymentStrategy['SIMPLE-EXTEND']
      });

      await handler(mockJobDocument, mockDb);

      expect(scheduleTask).not.toHaveBeenCalled();
    });

    it('should return early for SCHEDULED strategy', async () => {
      mockFindOne.mockResolvedValue({
        ...baseDeployment,
        strategy: DeploymentStrategy.SCHEDULED,
        schedule: '0 0 * * *'
      });

      await handler(mockJobDocument, mockDb);

      expect(scheduleTask).not.toHaveBeenCalled();
    });
  });

  describe('when strategy is INFINITE', () => {
    beforeEach(() => {
      mockFindOne.mockResolvedValue({
        ...baseDeployment,
        strategy: DeploymentStrategy.INFINITE
      });
    });

    describe('when running jobs exceed replicas', () => {
      it('should schedule STOP task when running jobs exceed replicas by 1', async () => {
        mockCountDocuments.mockResolvedValue(4); // 4 jobs, 3 replicas

        await handler(mockJobDocument, mockDb);

        expect(scheduleTask).toHaveBeenCalledWith(
          mockDb,
          TaskType.STOP,
          testDeployment,
          DeploymentStatus.RUNNING,
          mockNow,
          { limit: 1, reason: 'overcount', idempotent: true }
        );
      });

      it('should schedule STOP task with correct excess count for multiple excess jobs', async () => {
        mockCountDocuments.mockResolvedValue(8); // 8 jobs, 3 replicas = 5 excess

        await handler(mockJobDocument, mockDb);

        expect(scheduleTask).toHaveBeenCalledWith(
          mockDb,
          TaskType.STOP,
          testDeployment,
          DeploymentStatus.RUNNING,
          mockNow,
          { limit: 1, reason: 'overcount', idempotent: true }
        );
      });

      it('should count only QUEUED and RUNNING jobs, of every revision', async () => {
        mockCountDocuments.mockResolvedValue(4);

        await handler(mockJobDocument, mockDb);

        expect(mockCountDocuments).toHaveBeenCalledWith({
          deployment: testJobDeployment,
          state: {
            $in: [JobState.QUEUED, JobState.RUNNING],
          },
        });
      });
    });

    describe('rotation', () => {
      it("is keyed on the job so a second RUNNING write queues nothing new, and fixes no revision: it lists the one active when it runs", async () => {
        mockCountDocuments.mockResolvedValue(3);

        await handler({ ...mockJobDocument, revision: 4 }, mockDb);

        expect(scheduleTask).toHaveBeenCalledWith(
          mockDb,
          TaskType.LIST,
          testDeployment,
          DeploymentStatus.RUNNING,
          expect.any(Date),
          { job: testJob, limit: 1, idempotent: true }
        );
      });
    });

    describe('when running jobs do not exceed replicas', () => {
      it('should schedule LIST task when running jobs equal replicas', async () => {
        mockCountDocuments.mockResolvedValue(3); // 3 jobs, 3 replicas

        await handler(mockJobDocument, mockDb);

        expect(scheduleTask).toHaveBeenCalledWith(
          mockDb,
          TaskType.LIST,
          testDeployment,
          DeploymentStatus.RUNNING,
          expect.any(Date),
          { job: testJob, limit: 1, idempotent: true }
        );
      });

      /*
       * TODO: Should we in this case schedule immediately?
       */
      it('should schedule LIST task when running jobs are less than replicas', async () => {
        mockCountDocuments.mockResolvedValue(1); // 1 job, 3 replicas

        await handler(mockJobDocument, mockDb);

        expect(scheduleTask).toHaveBeenCalledWith(
          mockDb,
          TaskType.LIST,
          testDeployment,
          DeploymentStatus.RUNNING,
          expect.any(Date), { job: testJob, limit: 1, idempotent: true }
        );
      });

      /*
       * TODO: Should we in this case schedule immediately?
       */
      it('should schedule LIST task when there are no running jobs', async () => {
        mockCountDocuments.mockResolvedValue(0);

        await handler(mockJobDocument, mockDb);

        expect(scheduleTask).toHaveBeenCalledWith(
          mockDb,
          TaskType.LIST,
          testDeployment,
          DeploymentStatus.RUNNING,
          expect.any(Date),
          { job: testJob, limit: 1, idempotent: true }
        );
      });

      it('schedules the rotation LIST rotation_time before the job times out, from when it started', async () => {
        mockFindOne.mockResolvedValue({
          ...baseDeployment,
          strategy: DeploymentStrategy.INFINITE,
          timeout: 60, // minutes
          rotation_time: 20,
        });
        mockCountDocuments.mockResolvedValue(3);

        await handler(mockJobDocument, mockDb);

        // Started 15:50, times out 16:50, rotates 20 minutes before.
        expect(scheduleTask).toHaveBeenCalledWith(
          mockDb,
          TaskType.LIST,
          testDeployment,
          DeploymentStatus.RUNNING,
          new Date('2025-12-02T16:30:00Z'),
          { job: testJob, limit: 1, idempotent: true }
        );
      });

      it('moves the rotation with the timeout', async () => {
        mockFindOne.mockResolvedValue({
          ...baseDeployment,
          strategy: DeploymentStrategy.INFINITE,
          timeout: 120, // minutes
          rotation_time: 20,
        });
        mockCountDocuments.mockResolvedValue(2);

        await handler(mockJobDocument, mockDb);

        // Started 15:50, times out 17:50, rotates 20 minutes before.
        expect(scheduleTask).toHaveBeenCalledWith(
          mockDb,
          TaskType.LIST,
          testDeployment,
          DeploymentStatus.RUNNING,
          new Date('2025-12-02T17:30:00Z'),
          { job: testJob, limit: 1, idempotent: true }
        );
      });

      it('does NOT schedule a proactive rotation LIST when timeout is omitted (extend-forever mode)', async () => {
        mockFindOne.mockResolvedValue({
          ...baseDeployment,
          strategy: DeploymentStrategy.INFINITE,
          timeout: undefined,
        });
        mockCountDocuments.mockResolvedValue(2);

        await handler(mockJobDocument, mockDb);

        expect(scheduleTask).not.toHaveBeenCalled();
      });
    });
  });
});
