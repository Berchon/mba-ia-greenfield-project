---
libs:
  "@nestjs/bullmq":
    version: "^12.1.0"
    context7_id: "/nestjs/docs.nestjs.com"
    fetched_at: "2026-12-23T16:41:00-03:00"
  "bullmq":
    version: "^6.9.0"
    context7_id: "/taskforcesh/bullmq"
    fetched_at: "2026-12-23T16:41:00-03:00"
  "typeorm":
    version: "^0.3.28"
    context7_id: "/typeorm/typeorm"
    fetched_at: "2026-12-23T16:41:00-03:00"
sources_mtime:
  docs/decisions/technical-decisions-phase-03-hardening.md: "2026-12-23T16:39:15-03:00"
---

# Library References

Context7-sourced excerpts for libraries referenced in `task-phase-03-hardening` (`TD-03`, `TD-04`, `TD-05`).

### @nestjs/bullmq

- **Async root configuration (`BullModule.forRootAsync`) with `prefix`:** Pass Redis connection options and optional `prefix` (e.g., `BULLMQ_PREFIX` for per-suite E2E queue isolation per `TD-05`) via `useFactory`:
  ```typescript
  BullModule.forRootAsync({
    imports: [ConfigModule],
    inject: [queueConfig.KEY],
    useFactory: (config: ConfigType<typeof queueConfig>) => ({
      connection: {
        host: config.host, // Docker Compose service name (e.g., 'redis')
        port: config.port,
      },
      prefix: config.prefix,
    }),
  })
  ```
- **Multiple named queues & producer injection:** Register both `VIDEO_PROCESSING_QUEUE` and `VIDEO_MAINTENANCE_QUEUE` via `BullModule.registerQueue({ name: ... })` and inject each `Queue` instance via `@InjectQueue(QUEUE_NAME)`.
- **Dedicated maintenance processor (`@Processor` + `WorkerHost`):** Decorate `VideoMaintenanceProcessor` with `@Processor(VIDEO_MAINTENANCE_QUEUE, { concurrency: 1 })` extending `WorkerHost` and implementing `process(job: Job): Promise<void>`. Keeping `concurrency: 1` on `video-maintenance` isolates reconciliation ticks from `video-processing` worker concurrency (`TD-03`).

### bullmq

- **BullMQ v6 Job Schedulers (`upsertJobScheduler`, `TD-03`):** Legacy v5 repeatable jobs (`repeat` option on `queue.add`) are replaced in BullMQ v6 by Job Schedulers. `upsertJobScheduler` is idempotent across restarts and N worker replicas (re-upserting replaces the schedule and template; only the next iteration's job is stored in Redis so jobs do not pile up while no worker runs):
  ```typescript
  await maintenanceQueue.upsertJobScheduler(
    'video-reconcile',
    { every: intervalMs },
    {
      name: 'reconcile-videos',
      data: {},
      opts: {
        attempts: 1,
        removeOnComplete: 20,
        removeOnFail: 50,
      },
    },
  );
  ```
  - **Template restrictions:** `JobTemplate.opts` must **not** set `jobId`, `delay`, `deduplication`, or `repeat`.
  - **Inspection & removal:** `getJobScheduler(key)` / `getJobSchedulers()` identify schedulers by `key` (the scheduler ID passed to `upsertJobScheduler`); `removeJobScheduler(key)` removes the scheduler and its pending delayed job.
- **Job state inspection & cleanup (`getJob`, `getState`, `remove`, `TD-04`):**
  ```typescript
  const job = await videoProcessingQueue.getJob(video.id);
  const state = job ? await job.getState() : 'unknown';
  // States: 'waiting' | 'active' | 'delayed' | 'prioritized' | 'waiting-children' | 'paused' | 'completed' | 'failed' | 'unknown'
  ```
  - Active/queued states (`'active'`, `'waiting'`, `'delayed'`, `'prioritized'`, `'waiting-children'`, `'paused'`): leave untouched.
  - Missing job (`!job` or `'unknown'`) or stale `'completed'` job (remove via `await job.remove()` first because `jobId === video.id` deduplicates re-enqueue): re-enqueue `process-video` with `jobId: video.id`.
  - Orphaned `'failed'` job: conditionally transition the stuck `PROCESSING` row to `FAILED` with sanitized `processing_error`.
- **Queue teardown & prefix isolation (`prefix`, `obliterate`, `TD-05`):**
  - Construct queues/workers with a unique `prefix` (via `BULLMQ_PREFIX`) to isolate E2E runs from the live `video-worker` container's default `bull` namespace.
  - During E2E `afterAll`, close the worker first and destroy the isolated test queue cleanly with `await queue.obliterate({ force: true })` (pauses the queue and removes all jobs/keys even if active jobs existed).
  - Note: Context7 served current `bullmq` documentation (`v6.9.0` has no separately versioned snapshot; `upsertJobScheduler`, `getJob`, `getState`, `remove`, and `obliterate({ force: true })` are current v6 APIs).

### typeorm

- **Dedicated single-connection `QueryRunner` (`dataSource.createQueryRunner()`, `TD-04`):** PostgreSQL session-level advisory locks (`pg_try_advisory_lock` / `pg_advisory_unlock`) are bound to a specific database connection/session, so they MUST execute on a single dedicated `QueryRunner` (never across arbitrary pooled `dataSource.query()` calls) and MUST **not** hold an open transaction across external S3/Redis I/O:
  ```typescript
  const queryRunner = this.dataSource.createQueryRunner();
  await queryRunner.connect();
  let lockAcquired = false;
  try {
    const [{ acquired }] = await queryRunner.query(
      'SELECT pg_try_advisory_lock($1) AS acquired',
      [RECONCILE_ADVISORY_LOCK_KEY],
    );
    lockAcquired = Boolean(acquired);
    if (!lockAcquired) {
      return;
    }
    // Run bounded DRAFT and stuck-PROCESSING reconciliation passes here
  } finally {
    if (lockAcquired) {
      await queryRunner.query('SELECT pg_advisory_unlock($1)', [
        RECONCILE_ADVISORY_LOCK_KEY,
      ]);
    }
    await queryRunner.release();
  }
  ```
  - `connect()` acquires one real pooled connection; `release()` in `finally` guarantees the connection is returned to the pool even on thrown errors, and if the process crashes abruptly, PostgreSQL releases the session advisory lock automatically when the TCP connection closes.
