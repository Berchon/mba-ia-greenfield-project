import { renameSync, unlinkSync, writeFileSync } from 'node:fs';
import {
  WORKER_HEALTH_FILE,
  WORKER_HEARTBEAT_INTERVAL_MS,
  WORKER_HEARTBEAT_STALE_MS,
  WorkerHeartbeatService,
} from './worker-heartbeat.service';

jest.mock('node:fs', () => ({
  writeFileSync: jest.fn(),
  renameSync: jest.fn(),
  unlinkSync: jest.fn(),
}));

describe('WorkerHeartbeatService', () => {
  const mockedWriteFileSync = jest.mocked(writeFileSync);
  const mockedRenameSync = jest.mocked(renameSync);
  const mockedUnlinkSync = jest.mocked(unlinkSync);

  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-12-23T18:00:00.000Z'));
    jest.clearAllMocks();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('writes heartbeat payload atomically on start and refreshes periodically', () => {
    const service = new WorkerHeartbeatService();
    const expectedTmp = `${WORKER_HEALTH_FILE}.${process.pid}.tmp`;

    service.start();

    expect(mockedWriteFileSync).toHaveBeenCalledTimes(1);
    expect(mockedWriteFileSync).toHaveBeenCalledWith(
      expectedTmp,
      JSON.stringify({ pid: process.pid, timestamp: Date.now() }),
      'utf8',
    );
    expect(mockedRenameSync).toHaveBeenCalledWith(
      expectedTmp,
      WORKER_HEALTH_FILE,
    );

    const firstTimestamp = Date.now();
    jest.advanceTimersByTime(WORKER_HEARTBEAT_INTERVAL_MS);

    expect(mockedWriteFileSync).toHaveBeenCalledTimes(2);
    expect(mockedWriteFileSync).toHaveBeenLastCalledWith(
      expectedTmp,
      JSON.stringify({
        pid: process.pid,
        timestamp: firstTimestamp + WORKER_HEARTBEAT_INTERVAL_MS,
      }),
      'utf8',
    );
    expect(WORKER_HEARTBEAT_STALE_MS).toBeGreaterThan(
      WORKER_HEARTBEAT_INTERVAL_MS * 3,
    );

    service.onApplicationShutdown();
  });

  it('does not create duplicate intervals when start is called more than once', () => {
    const service = new WorkerHeartbeatService();

    service.start({ intervalMs: 5_000, healthFile: '/tmp/custom-health' });
    service.start({ intervalMs: 5_000, healthFile: '/tmp/custom-health' });
    expect(mockedWriteFileSync).toHaveBeenCalledTimes(2);

    jest.advanceTimersByTime(5_000);
    expect(mockedWriteFileSync).toHaveBeenCalledTimes(3);

    service.onApplicationShutdown();
  });

  it('clears the interval and removes the heartbeat file on shutdown', () => {
    const service = new WorkerHeartbeatService();
    service.start({ healthFile: '/tmp/custom-worker-health' });

    service.onApplicationShutdown();

    expect(mockedUnlinkSync).toHaveBeenCalledWith('/tmp/custom-worker-health');

    jest.advanceTimersByTime(WORKER_HEARTBEAT_INTERVAL_MS * 2);
    expect(mockedWriteFileSync).toHaveBeenCalledTimes(1);
  });

  it('ignores ENOENT when removing an already absent heartbeat file on shutdown', () => {
    const service = new WorkerHeartbeatService();
    service.start();

    const enoentError = Object.assign(new Error('missing file'), {
      code: 'ENOENT',
    });
    mockedUnlinkSync.mockImplementationOnce(() => {
      throw enoentError;
    });

    expect(() => service.onApplicationShutdown()).not.toThrow();
  });

  it('does not attempt to remove the heartbeat file if start was never called', () => {
    const service = new WorkerHeartbeatService();

    service.onApplicationShutdown();

    expect(mockedUnlinkSync).not.toHaveBeenCalled();
  });

  it('swallows filesystem write errors so the worker can go stale without crashing', () => {
    mockedWriteFileSync.mockImplementationOnce(() => {
      throw new Error('ENOSPC');
    });

    const service = new WorkerHeartbeatService();
    expect(() => service.start()).not.toThrow();
    expect(mockedRenameSync).not.toHaveBeenCalled();

    service.onApplicationShutdown();
  });
});
