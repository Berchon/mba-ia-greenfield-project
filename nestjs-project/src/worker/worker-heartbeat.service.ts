import { Injectable, Logger, OnApplicationShutdown } from '@nestjs/common';
import { renameSync, unlinkSync, writeFileSync } from 'node:fs';

export const WORKER_HEALTH_FILE = '/tmp/worker-health';
export const WORKER_HEARTBEAT_INTERVAL_MS = 10_000;
export const WORKER_HEARTBEAT_STALE_MS = 35_000;

export interface WorkerHeartbeatOptions {
  healthFile?: string;
  intervalMs?: number;
}

@Injectable()
export class WorkerHeartbeatService implements OnApplicationShutdown {
  private readonly logger = new Logger(WorkerHeartbeatService.name);
  private timer: NodeJS.Timeout | null = null;
  private healthFile = WORKER_HEALTH_FILE;
  private started = false;

  start(options: WorkerHeartbeatOptions = {}): void {
    this.healthFile = options.healthFile ?? WORKER_HEALTH_FILE;
    const intervalMs = options.intervalMs ?? WORKER_HEARTBEAT_INTERVAL_MS;

    this.started = true;
    this.writeHeartbeat();

    if (this.timer) {
      return;
    }

    this.timer = setInterval(() => {
      this.writeHeartbeat();
    }, intervalMs);
    this.timer.unref?.();
  }

  onApplicationShutdown(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }

    if (!this.started) {
      return;
    }

    this.started = false;
    this.removeHeartbeatFile();
  }

  private writeHeartbeat(): void {
    const tmpFile = `${this.healthFile}.${process.pid}.tmp`;
    const payload = JSON.stringify({
      pid: process.pid,
      timestamp: Date.now(),
    });

    try {
      writeFileSync(tmpFile, payload, 'utf8');
      renameSync(tmpFile, this.healthFile);
    } catch (err: unknown) {
      this.logger.warn(
        `Failed to refresh worker heartbeat file ${this.healthFile}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  private removeHeartbeatFile(): void {
    try {
      unlinkSync(this.healthFile);
    } catch (err: unknown) {
      if (
        err &&
        typeof err === 'object' &&
        'code' in err &&
        err.code === 'ENOENT'
      ) {
        return;
      }
      this.logger.warn(
        `Failed to remove worker heartbeat file ${this.healthFile}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }
}
