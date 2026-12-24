import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { WorkerHeartbeatService } from './worker/worker-heartbeat.service';
import { WorkerModule } from './worker/worker.module';

async function bootstrap(): Promise<void> {
  const logger = new Logger('VideoWorker');
  const app = await NestFactory.createApplicationContext(WorkerModule);
  app.enableShutdownHooks([], { useProcessExit: true });
  app.get(WorkerHeartbeatService).start();

  logger.log('Video processing worker started');
}

void bootstrap().catch((err: unknown) => {
  const logger = new Logger('VideoWorker');
  logger.error(
    'Failed to start video processing worker',
    err instanceof Error ? err.stack : String(err),
  );
  process.exit(1);
});
