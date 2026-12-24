import { execFile, spawn } from 'node:child_process';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  createConfirmedUserAndLogin,
  type ConfirmedUserSession,
} from './lib/fixtures.ts';
import {
  API_BASE_URL,
  MINIO_HOST_OVERRIDE,
  apiRequest,
  ensureApiReachable,
  type PresignedUploadResult,
} from './lib/http.ts';
import { ensureMailpitReachable } from './lib/mailpit.ts';
import {
  DEFAULT_PROOF_SIZE_BYTES,
  MIN_S3_MULTIPART_PART_SIZE_BYTES,
  createPaddedMp4Plan,
  generateFastStartBaseMp4,
  iteratePaddedMp4PartChunks,
  resolveAdaptivePartSizeBytes,
  type PaddedMp4Plan,
} from './lib/padded-mp4.ts';
import {
  IS_VERBOSE,
  assertCondition,
  assertStatus,
  runFlowMain,
  sleep,
} from './lib/runner.ts';

const execFileAsync = promisify(execFile);

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);
const COMPOSE_FILE = path.join(REPO_ROOT, 'nestjs-project', 'compose.yaml');
const MAX_VIDEO_FILE_SIZE_BYTES = DEFAULT_PROOF_SIZE_BYTES;
const BYTES_PER_MIB = 1024 * 1024;
const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface InitUploadResponse {
  videoId: string;
  shortCode: string;
  status: string;
  uploadId: string;
  storageKey: string;
  partSizeBytes: number;
  maxParts: number;
}

interface PresignPartResponse {
  partNumber: number;
  url: string;
  expiresIn: number;
}

interface ListPartsResponse {
  videoId: string;
  uploadId: string;
  parts: Array<{ partNumber: number; etag: string; size: number }>;
}

interface CompleteResponse {
  id: string;
  shortCode: string;
  status: string;
}

interface VideoStatusResponse {
  id: string;
  shortCode: string;
  title: string;
  status: string;
  mimeType: string;
  fileSize: number;
  durationSeconds: number | null;
  width: number | null;
  height: number | null;
  thumbnailUrl: string | null;
  streamUrl: string | null;
  downloadUrl: string | null;
  processingError: string | null;
}

interface ProbeTelemetry {
  httpProbes: number;
  httpFailures: number;
  httpLatenciesMs: number[];
  apiRssSamplesBytes: number[];
  hostRssPeakBytes: number;
}

interface ProbeController {
  stop: () => Promise<ProbeTelemetry>;
  sampleOnce: () => Promise<void>;
  latestApiRssBytes: () => number | null;
}

function parseOptionalPositiveIntEnv(name: string): number | undefined {
  const raw = process.env[name]?.trim();
  if (!raw) {
    return undefined;
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive safe integer, got "${raw}"`);
  }
  return parsed;
}

function parsePositiveIntEnv(name: string, defaultValue: number): number {
  return parseOptionalPositiveIntEnv(name) ?? defaultValue;
}

async function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return;
  }
  await new Promise<void>((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function formatMiB(bytes: number): string {
  return `${(bytes / BYTES_PER_MIB).toFixed(1)} MiB`;
}

function formatGiB(bytes: number): string {
  return `${(bytes / (1024 ** 3)).toFixed(2)} GiB`;
}

function parseDockerMemBytes(raw: string): number {
  const firstSegment = raw.split('/')[0]?.trim() ?? '';
  const match = /^([\d.]+)\s*([KMGT]?i?B)$/i.exec(firstSegment);
  if (!match) {
    throw new Error(`Unable to parse docker stats MemUsage: "${raw}"`);
  }
  const value = Number.parseFloat(match[1]);
  const unit = match[2].toLowerCase();
  const multipliers: Record<string, number> = {
    b: 1,
    kb: 1_000,
    mb: 1_000 ** 2,
    gb: 1_000 ** 3,
    tb: 1_000 ** 4,
    kib: 1024,
    mib: 1024 ** 2,
    gib: 1024 ** 3,
    tib: 1024 ** 4,
  };
  const multiplier = multipliers[unit];
  if (!multiplier || !Number.isFinite(value)) {
    throw new Error(`Unsupported docker stats memory unit: "${raw}"`);
  }
  return Math.round(value * multiplier);
}

async function dockerComposeExec(
  args: string[],
): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync('docker', ['compose', '-f', COMPOSE_FILE, ...args], {
    maxBuffer: 4 * 1024 * 1024,
  });
}

async function resolveComposeContainerId(service: string): Promise<string> {
  const { stdout } = await dockerComposeExec(['ps', '-q', service]);
  const containerId = stdout.trim();
  if (!containerId) {
    throw new Error(
      `Compose service "${service}" is not running. Run 'make up-backend' first.`,
    );
  }
  return containerId;
}

async function assertWorkerContainerHealthy(): Promise<void> {
  const workerId = await resolveComposeContainerId('video-worker');
  const { stdout } = await execFileAsync('docker', [
    'inspect',
    '--format',
    '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}',
    workerId,
  ]);
  const status = stdout.trim();
  if (status !== 'healthy') {
    throw new Error(
      `video-worker container is not healthy (status="${status}"). Check 'make logs-worker'.`,
    );
  }
}

async function sampleContainerRssBytes(containerId: string): Promise<number> {
  const { stdout } = await execFileAsync('docker', [
    'stats',
    '--no-stream',
    '--format',
    '{{.MemUsage}}',
    containerId,
  ]);
  return parseDockerMemBytes(stdout.trim());
}

function startConcurrentProbes(
  apiContainerId: string,
  externalSignal: AbortSignal,
): ProbeController {
  const telemetry: ProbeTelemetry = {
    httpProbes: 0,
    httpFailures: 0,
    httpLatenciesMs: [],
    apiRssSamplesBytes: [],
    hostRssPeakBytes: process.memoryUsage().rss,
  };

  const stopController = new AbortController();
  const loopSignal = AbortSignal.any([externalSignal, stopController.signal]);
  let latestApiRss: number | null = null;

  const recordHostRss = (): void => {
    const hostRss = process.memoryUsage().rss;
    if (hostRss > telemetry.hostRssPeakBytes) {
      telemetry.hostRssPeakBytes = hostRss;
    }
  };

  const runHttpProbe = async (): Promise<void> => {
    const t0 = performance.now();
    try {
      const res = await fetch(API_BASE_URL, {
        signal: AbortSignal.any([loopSignal, AbortSignal.timeout(5_000)]),
      });
      await res.text();
      const elapsed = performance.now() - t0;
      telemetry.httpProbes += 1;
      telemetry.httpLatenciesMs.push(elapsed);
      if (!res.ok) {
        telemetry.httpFailures += 1;
      }
    } catch {
      if (!loopSignal.aborted) {
        telemetry.httpProbes += 1;
        telemetry.httpFailures += 1;
      }
    }
    recordHostRss();
  };

  const runRssProbe = async (): Promise<void> => {
    try {
      const rss = await sampleContainerRssBytes(apiContainerId);
      latestApiRss = rss;
      telemetry.apiRssSamplesBytes.push(rss);
    } catch {
      // Non-fatal single stats sample miss; loop continues until stopped.
    }
    recordHostRss();
  };

  const httpLoop = (async () => {
    while (!loopSignal.aborted) {
      await runHttpProbe();
      await abortableSleep(500, loopSignal);
    }
  })();

  const rssLoop = (async () => {
    while (!loopSignal.aborted) {
      await runRssProbe();
      await abortableSleep(1_500, loopSignal);
    }
  })();

  return {
    sampleOnce: async () => {
      await Promise.all([runHttpProbe(), runRssProbe()]);
    },
    latestApiRssBytes: () => latestApiRss,
    stop: async () => {
      stopController.abort();
      await Promise.allSettled([httpLoop, rssLoop]);
      return telemetry;
    },
  };
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) {
    return 0;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1),
  );
  return sorted[idx];
}

/**
 * Streams a multipart part directly to an S3/MinIO presigned URL using zero-copy
 * chunks from `iteratePaddedMp4PartChunks` with backpressure and abort support.
 */
async function uploadChunkedToPresignedUrl(
  presignedUrl: string,
  contentLength: number,
  chunks: Iterable<Buffer>,
  options: {
    contentType: string;
    httpAgent: http.Agent;
    httpsAgent: https.Agent;
    signal: AbortSignal;
  },
): Promise<PresignedUploadResult> {
  if (options.signal.aborted) {
    throw new Error('Upload aborted by signal');
  }

  const parsed = new URL(presignedUrl);
  const isHttps = parsed.protocol === 'https:';
  const explicitOverride = process.env.MINIO_HOST_OVERRIDE?.trim();
  const useOverride =
    parsed.hostname === 'minio' ||
    (parsed.hostname === 'minio.localhost' && Boolean(explicitOverride));
  const connectHost = useOverride
    ? explicitOverride || MINIO_HOST_OVERRIDE
    : parsed.hostname;
  const connectPort =
    parsed.port !== '' ? Number(parsed.port) : isHttps ? 443 : 80;
  const needsHostHeader = connectHost !== parsed.hostname;

  const headers: Record<string, string> = {
    'Content-Type': options.contentType,
    'Content-Length': String(contentLength),
  };
  if (needsHostHeader) {
    headers.Host = parsed.host;
  }

  return new Promise<PresignedUploadResult>((resolve, reject) => {
    const transport = isHttps ? https : http;
    let settled = false;

    const finishReject = (err: unknown): void => {
      if (settled) {
        return;
      }
      settled = true;
      options.signal.removeEventListener('abort', onAbort);
      reject(err instanceof Error ? err : new Error(String(err)));
    };

    const finishResolve = (result: PresignedUploadResult): void => {
      if (settled) {
        return;
      }
      settled = true;
      options.signal.removeEventListener('abort', onAbort);
      resolve(result);
    };

    const req = transport.request(
      {
        hostname: connectHost,
        port: connectPort,
        method: 'PUT',
        path: `${parsed.pathname}${parsed.search}`,
        headers,
        agent: isHttps ? options.httpsAgent : options.httpAgent,
      },
      (res) => {
        const responseChunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => responseChunks.push(chunk));
        res.on('end', () => {
          const body = Buffer.concat(responseChunks).toString('utf8');
          const rawEtag = res.headers.etag ?? '';
          const etag = Array.isArray(rawEtag) ? rawEtag[0] : rawEtag;
          finishResolve({
            status: res.statusCode ?? 0,
            etag,
            body,
          });
        });
        res.on('error', finishReject);
      },
    );

    const onAbort = (): void => {
      req.destroy(new Error('Upload interrupted by signal'));
      finishReject(new Error('Upload interrupted by signal'));
    };

    options.signal.addEventListener('abort', onAbort, { once: true });
    req.on('error', finishReject);

    const pump = async (): Promise<void> => {
      try {
        for (const chunk of chunks) {
          if (settled || options.signal.aborted) {
            return;
          }
          const canContinue = req.write(chunk);
          if (!canContinue) {
            await new Promise<void>((drainResolve, drainReject) => {
              const onDrain = (): void => {
                cleanupListeners();
                drainResolve();
              };
              const onErr = (err: Error): void => {
                cleanupListeners();
                drainReject(err);
              };
              const onClose = (): void => {
                cleanupListeners();
                drainReject(new Error('Socket closed before drain'));
              };
              const cleanupListeners = (): void => {
                req.off('drain', onDrain);
                req.off('error', onErr);
                req.off('close', onClose);
              };
              req.once('drain', onDrain);
              req.once('error', onErr);
              req.once('close', onClose);
            });
          }
        }
        if (!settled && !options.signal.aborted) {
          req.end();
        }
      } catch (err) {
        req.destroy();
        finishReject(err);
      }
    };

    void pump();
  });
}

/**
 * Verifies GET /videos/:shortCode/download response headers and first MP4 chunk
 * without buffering a 10 GiB response body into host memory.
 */
async function verifyStreamingDownloadHeaders(
  shortCode: string,
  expectedBytes: number,
  expectedPrefix: Buffer,
): Promise<void> {
  const controller = new AbortController();
  const response = await fetch(`${API_BASE_URL}/videos/${shortCode}/download`, {
    signal: controller.signal,
  });

  try {
    assertStatus(response.status, 200, 'video download headers');
    const disposition = response.headers.get('content-disposition') ?? '';
    assertCondition(
      disposition.toLowerCase().startsWith('attachment;'),
      `expected attachment Content-Disposition, got "${disposition}"`,
    );
    const contentLength = response.headers.get('content-length');
    assertCondition(
      contentLength === String(expectedBytes),
      `expected Content-Length=${expectedBytes}, got "${contentLength}"`,
    );

    const reader = response.body?.getReader();
    assertCondition(reader !== undefined, 'download response has no readable body');
    const first = await reader.read();
    assertCondition(
      !first.done && first.value !== undefined && first.value.byteLength >= 12,
      'download response did not yield initial MP4 bytes',
    );
    const sampleLen = Math.min(first.value.byteLength, expectedPrefix.byteLength, 64);
    assertCondition(
      Buffer.from(first.value.subarray(0, sampleLen)).equals(
        expectedPrefix.subarray(0, sampleLen),
      ),
      'initial bytes of /download response did not match uploaded MP4 header',
    );
    await reader.cancel();
  } finally {
    controller.abort();
  }
}

async function runMinioMc(command: string, target: string): Promise<void> {
  await dockerComposeExec([
    'exec',
    '-T',
    'minio',
    'sh',
    '-c',
    `MC_HOST_local="http://$MINIO_ROOT_USER:$MINIO_ROOT_PASSWORD@127.0.0.1:9000" ${command}`,
    '--',
    target,
  ]);
}

async function removeMinioObject(
  bucket: string,
  key: string,
  incomplete = false,
): Promise<void> {
  const flags = incomplete ? '--force --incomplete' : '--force';
  await runMinioMc(`mc rm ${flags} "$1" >/dev/null 2>&1 || true`, `local/${bucket}/${key}`);
}

async function minioObjectExists(bucket: string, key: string): Promise<boolean> {
  try {
    await runMinioMc('mc stat "$1" >/dev/null 2>&1', `local/${bucket}/${key}`);
    return true;
  } catch {
    return false;
  }
}

async function cleanupProofDatabaseRecords(
  videoId: string,
  userId: string,
): Promise<void> {
  if (videoId && !UUID_REGEX.test(videoId)) {
    throw new Error(`Refusing to delete non-UUID videoId: ${videoId}`);
  }
  if (userId && !UUID_REGEX.test(userId)) {
    throw new Error(`Refusing to delete non-UUID userId: ${userId}`);
  }

  const sqlStatements: string[] = [];
  const psqlVars: string[] = [];

  if (videoId) {
    psqlVars.push('-v', `video_id=${videoId}`);
    sqlStatements.push('DELETE FROM videos WHERE id = :\'video_id\'::uuid;');
  }
  if (userId) {
    psqlVars.push('-v', `user_id=${userId}`);
    sqlStatements.push(
      'DELETE FROM channels WHERE user_id = :\'user_id\'::uuid;',
      'DELETE FROM refresh_tokens WHERE user_id = :\'user_id\'::uuid;',
      'DELETE FROM verification_tokens WHERE user_id = :\'user_id\'::uuid;',
      'DELETE FROM users WHERE id = :\'user_id\'::uuid;',
    );
  }

  if (sqlStatements.length === 0) {
    return;
  }

  const sql = `${sqlStatements.join('\n')}\n`;

  await new Promise<void>((resolve, reject) => {
    const child = spawn(
      'docker',
      [
        'compose',
        '-f',
        COMPOSE_FILE,
        'exec',
        '-T',
        'db',
        'psql',
        '-U',
        'streamtube',
        '-d',
        'streamtube',
        '-v',
        'ON_ERROR_STOP=1',
        ...psqlVars,
        '-f',
        '-',
      ],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    );

    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`psql exited with code ${code}: ${stderr.trim()}`));
      }
    });
    child.stdin.end(sql);
  });
}

await runFlowMain(
  '05 — Real 10 GiB Non-Blocking Upload, Resume, Bounded RSS & Range-Seeking Proof',
  async (runner) => {
    const proofSizeBytes = parsePositiveIntEnv(
      'PROOF_SIZE_BYTES',
      DEFAULT_PROOF_SIZE_BYTES,
    );
    assertCondition(
      proofSizeBytes <= MAX_VIDEO_FILE_SIZE_BYTES,
      `PROOF_SIZE_BYTES (${proofSizeBytes}) exceeds API limit (${MAX_VIDEO_FILE_SIZE_BYTES} = 10 GiB)`,
    );
    assertCondition(
      proofSizeBytes > MIN_S3_MULTIPART_PART_SIZE_BYTES,
      `PROOF_SIZE_BYTES (${proofSizeBytes}) must be > ${MIN_S3_MULTIPART_PART_SIZE_BYTES} (5 MiB) so multi-part resume can be verified`,
    );

    const explicitPartSize = parseOptionalPositiveIntEnv('PROOF_PART_SIZE_BYTES');
    const partSizeBytes = resolveAdaptivePartSizeBytes(
      proofSizeBytes,
      explicitPartSize,
    );
    const maxApiLatencyMs = parsePositiveIntEnv('PROOF_API_MAX_LATENCY_MS', 2_000);
    const maxApiRssDeltaBytes =
      parsePositiveIntEnv('PROOF_API_MAX_RSS_DELTA_MIB', 150) * BYTES_PER_MIB;
    const maxHostRssBytes =
      parsePositiveIntEnv('PROOF_HOST_MAX_RSS_MIB', 150) * BYTES_PER_MIB;
    const workerTimeoutMs = parsePositiveIntEnv('PROOF_WORKER_TIMEOUT_MS', 60_000);
    const simulateFailureAfterPart = parseOptionalPositiveIntEnv(
      'PROOF_SIMULATE_FAILURE_AFTER_PART',
    );

    const videosBucket = process.env.STORAGE_VIDEOS_BUCKET?.trim() || 'videos';
    const thumbnailsBucket =
      process.env.STORAGE_THUMBNAILS_BUCKET?.trim() || 'thumbnails';

    const abortController = new AbortController();
    const onSignal = (sig: NodeJS.Signals): void => {
      console.error(
        `\n[signal] Received ${sig} — aborting transfer and running guaranteed cleanup...`,
      );
      abortController.abort();
    };
    process.on('SIGINT', onSignal);
    process.on('SIGTERM', onSignal);

    const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 4 });
    const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 4 });

    let apiContainerId = '';
    let baselineApiRssBytes = 0;
    let plan!: PaddedMp4Plan;
    let owner: ConfirmedUserSession | null = null;
    let videoId = '';
    let shortCode = '';
    let storageKey = '';
    let uploadCompleted = false;
    let probeController: ProbeController | null = null;

    const cleanup = async (): Promise<void> => {
      if (probeController) {
        await probeController.stop();
        probeController = null;
      }
      httpAgent.destroy();
      httpsAgent.destroy();

      const cleanupErrors: string[] = [];

      if (videoId && owner && !uploadCompleted) {
        try {
          const abortRes = await apiRequest(`/videos/${videoId}/uploads/abort`, {
            method: 'POST',
            token: owner.accessToken,
          });
          if (abortRes.status !== 204 && abortRes.status !== 404) {
            cleanupErrors.push(
              `API abort returned HTTP ${abortRes.status}: ${JSON.stringify(abortRes.data)}`,
            );
          }
        } catch (err) {
          cleanupErrors.push(
            `API abort error: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }

      if (storageKey) {
        const thumbnailKey = storageKey.replace(/\/[^/]+$/, '/thumbnail.jpg');
        try {
          await removeMinioObject(videosBucket, storageKey, false);
          await removeMinioObject(videosBucket, storageKey, true);
          await removeMinioObject(thumbnailsBucket, thumbnailKey, false);

          const stillExists = await minioObjectExists(videosBucket, storageKey);
          if (stillExists) {
            cleanupErrors.push(
              `MinIO object ${videosBucket}/${storageKey} still exists after cleanup`,
            );
          }
        } catch (err) {
          cleanupErrors.push(
            `MinIO cleanup error: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }

      if (videoId || owner?.id) {
        try {
          await cleanupProofDatabaseRecords(videoId, owner?.id ?? '');
        } catch (err) {
          cleanupErrors.push(
            `DB cleanup error: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }

      if (cleanupErrors.length > 0) {
        console.error(
          `  [cleanup] Failed with errors:\n    - ${cleanupErrors.join('\n    - ')}`,
        );
        process.exitCode = 1;
      } else if (storageKey || videoId || owner?.id) {
        console.log(
          `  [cleanup] Verified zero residue (aborted/deleted MinIO objects & proof DB fixture).`,
        );
      }
    };

    try {
      await runner.step(
        'happy',
        `Preflight API, Mailpit, healthy video-worker, and baseline nestjs-api RSS`,
        async () => {
          await ensureApiReachable();
          await ensureMailpitReachable();
          await assertWorkerContainerHealthy();
          apiContainerId = await resolveComposeContainerId('nestjs-api');
          baselineApiRssBytes = await sampleContainerRssBytes(apiContainerId);
          console.log(
            `       config: target=${proofSizeBytes} bytes (${formatGiB(proofSizeBytes)}), partSize=${formatMiB(partSizeBytes)}, baselineApiRss=${formatMiB(baselineApiRssBytes)}`,
          );
        },
      );

      await runner.step(
        'happy',
        `Generate fast-start MP4 head in RAM and build O(1)-memory padded MP4 plan (${proofSizeBytes} bytes)`,
        async () => {
          const baseMp4 = generateFastStartBaseMp4({
            durationSeconds: 2,
            width: 320,
            height: 180,
            fps: 15,
          });
          plan = createPaddedMp4Plan(baseMp4, proofSizeBytes, {
            partSizeBytes,
          });
          assertCondition(
            plan.totalBytes === proofSizeBytes,
            `plan totalBytes mismatch: ${plan.totalBytes} !== ${proofSizeBytes}`,
          );
          assertCondition(
            plan.partCount >= 2,
            `expected at least 2 parts for resume verification, got ${plan.partCount}`,
          );
          console.log(
            `       layout: baseMp4=${plan.baseMp4Length}B, freeBox=${plan.freeBoxTotalBytes}B, parts=${plan.partCount} x ${formatMiB(plan.partSizeBytes)}, zeroBuf=${formatMiB(plan.zeroBuffer.byteLength)}`,
          );
        },
      );

      await runner.step(
        'happy',
        'Provision fresh confirmed proof user via API + Mailpit',
        async () => {
          owner = await createConfirmedUserAndLogin('video-large');
        },
      );

      await runner.step(
        'happy',
        `POST /videos/uploads/init registers DRAFT video (${proofSizeBytes} bytes) (201)`,
        async () => {
          assertCondition(owner !== null, 'missing owner session');
          const res = await apiRequest<InitUploadResponse>('/videos/uploads/init', {
            method: 'POST',
            token: owner.accessToken,
            body: {
              fileName: 'streamtube-10gib-proof.mp4',
              mimeType: 'video/mp4',
              fileSize: proofSizeBytes,
              title: 'StreamTube Large Upload Proof',
            },
          });
          assertStatus(res.status, 201, 'initiate large upload', res.data);
          assertCondition(
            res.data.status === 'DRAFT',
            `expected DRAFT, got ${res.data.status}`,
          );
          assertCondition(
            res.data.shortCode.length === 11,
            `expected 11-char shortCode, got ${res.data.shortCode}`,
          );
          videoId = res.data.videoId;
          shortCode = res.data.shortCode;
          storageKey = res.data.storageKey;
        },
      );

      const resumeAfterPart = Math.max(1, Math.floor(plan.partCount / 2));
      let uploadStartedAt = 0;
      let uploadedBytes = 0;

      const uploadPartRange = async (
        startPart: number,
        endPart: number,
      ): Promise<Array<{ partNumber: number; etag: string }>> => {
        assertCondition(owner !== null, 'missing owner session');
        const results: Array<{ partNumber: number; etag: string }> = [];
        const logInterval = Math.max(1, Math.floor(plan.partCount / 10));

        for (let partNumber = startPart; partNumber <= endPart; partNumber++) {
          if (abortController.signal.aborted) {
            throw new Error('Upload interrupted by signal');
          }

          const presign = await apiRequest<PresignPartResponse>(
            `/videos/${videoId}/uploads/parts`,
            {
              method: 'POST',
              token: owner.accessToken,
              body: { partNumber },
            },
          );
          assertStatus(presign.status, 200, `presign part ${partNumber}`, presign.data);
          assertCondition(
            presign.data.partNumber === partNumber,
            `partNumber mismatch for part ${partNumber}`,
          );

          const partSpec = plan.parts[partNumber - 1];
          const put = await uploadChunkedToPresignedUrl(
            presign.data.url,
            partSpec.length,
            iteratePaddedMp4PartChunks(plan, partNumber),
            {
              contentType: 'video/mp4',
              httpAgent,
              httpsAgent,
              signal: abortController.signal,
            },
          );
          assertStatus(put.status, 200, `direct MinIO PUT part ${partNumber}`, put.body);
          assertCondition(
            put.etag.length > 0,
            `missing ETag header for part ${partNumber}`,
          );

          uploadedBytes += partSpec.length;
          results.push({ partNumber, etag: put.etag });

          if (
            simulateFailureAfterPart !== undefined &&
            partNumber === simulateFailureAfterPart
          ) {
            throw new Error(
              `Simulated mid-upload failure after part ${partNumber} (PROOF_SIMULATE_FAILURE_AFTER_PART)`,
            );
          }

          if (
            IS_VERBOSE ||
            partNumber === startPart ||
            partNumber === endPart ||
            partNumber % logInterval === 0
          ) {
            const elapsedSec = Math.max(
              0.001,
              (performance.now() - uploadStartedAt) / 1000,
            );
            const throughputMiBs = uploadedBytes / BYTES_PER_MIB / elapsedSec;
            const pct = ((uploadedBytes / plan.totalBytes) * 100).toFixed(1);
            const apiRss = probeController?.latestApiRssBytes();
            console.log(
              `       [upload] part ${partNumber}/${plan.partCount} (${pct}%) | ${formatMiB(uploadedBytes)} | ${throughputMiBs.toFixed(1)} MiB/s | hostRss=${formatMiB(process.memoryUsage().rss)} | apiRss=${apiRss !== null && apiRss !== undefined ? formatMiB(apiRss) : 'sampling'}`,
            );
          }
        }
        return results;
      };

      probeController = startConcurrentProbes(apiContainerId, abortController.signal);
      await probeController.sampleOnce();
      uploadStartedAt = performance.now();

      await runner.step(
        'happy',
        `Upload parts 1..${resumeAfterPart} directly to MinIO with concurrent API latency & RSS probes`,
        async () => {
          await uploadPartRange(1, resumeAfterPart);
        },
      );

      let resumedParts: Array<{ partNumber: number; etag: string }> = [];

      await runner.step(
        'happy',
        `Pause mid-upload and verify GET /videos/:id/uploads/parts resume (${resumeAfterPart} parts listed) (200)`,
        async () => {
          assertCondition(owner !== null, 'missing owner session');
          const res = await apiRequest<ListPartsResponse>(
            `/videos/${videoId}/uploads/parts`,
            { token: owner.accessToken },
          );
          assertStatus(res.status, 200, 'list uploaded parts for resume', res.data);
          assertCondition(
            res.data.parts.length === resumeAfterPart,
            `expected ${resumeAfterPart} listed parts, got ${res.data.parts.length}`,
          );

          for (let i = 0; i < resumeAfterPart; i++) {
            const listed = res.data.parts[i];
            const expected = plan.parts[i];
            assertCondition(
              listed.partNumber === expected.partNumber,
              `listed part[${i}].partNumber=${listed.partNumber}, expected ${expected.partNumber}`,
            );
            assertCondition(
              listed.size === expected.length,
              `listed part[${i}].size=${listed.size}, expected ${expected.length}`,
            );
            assertCondition(
              listed.etag.length > 0,
              `listed part[${i}] missing etag`,
            );
          }

          resumedParts = res.data.parts.map((p) => ({
            partNumber: p.partNumber,
            etag: p.etag,
          }));
        },
      );

      let remainingParts: Array<{ partNumber: number; etag: string }> = [];

      let uploadFinishedAt = 0;
      await runner.step(
        'happy',
        `Resume and upload remaining parts ${resumeAfterPart + 1}..${plan.partCount} directly to MinIO`,
        async () => {
          remainingParts = await uploadPartRange(resumeAfterPart + 1, plan.partCount);
          uploadFinishedAt = performance.now();
        },
      );

      await runner.step(
        'happy',
        'Verify concurrent API HTTP responsiveness and bounded container/host RSS during upload',
        async () => {
          assertCondition(probeController !== null, 'probeController not initialized');
          await probeController.sampleOnce();
          const telemetry = await probeController.stop();
          probeController = null;

          const totalUploadSec = Math.max(
            0.001,
            (uploadFinishedAt - uploadStartedAt) / 1000,
          );
          const avgThroughputMiBs = plan.totalBytes / BYTES_PER_MIB / totalUploadSec;
          const p95Latency = percentile(telemetry.httpLatenciesMs, 95);
          const maxLatency = percentile(telemetry.httpLatenciesMs, 100);
          const peakApiRss = Math.max(
            baselineApiRssBytes,
            ...telemetry.apiRssSamplesBytes,
          );
          const apiRssDelta = peakApiRss - baselineApiRssBytes;

          console.log(
            `       telemetry: upload=${totalUploadSec.toFixed(1)}s (${avgThroughputMiBs.toFixed(1)} MiB/s) | httpProbes=${telemetry.httpProbes} (failures=${telemetry.httpFailures}, p95=${p95Latency.toFixed(1)}ms, max=${maxLatency.toFixed(1)}ms) | apiRss=${formatMiB(baselineApiRssBytes)}->${formatMiB(peakApiRss)} (delta=${formatMiB(apiRssDelta)}) | hostPeakRss=${formatMiB(telemetry.hostRssPeakBytes)}`,
          );

          assertCondition(
            telemetry.httpProbes >= 1,
            'expected at least 1 concurrent HTTP probe during upload',
          );
          assertCondition(
            telemetry.httpFailures === 0,
            `expected 0 failed API probes during upload, got ${telemetry.httpFailures}`,
          );
          assertCondition(
            maxLatency <= maxApiLatencyMs,
            `API probe max latency ${maxLatency.toFixed(1)}ms exceeded ${maxApiLatencyMs}ms`,
          );
          assertCondition(
            telemetry.apiRssSamplesBytes.length >= 1,
            'expected at least 1 docker stats RSS sample during upload',
          );
          assertCondition(
            apiRssDelta <= maxApiRssDeltaBytes,
            `nestjs-api RSS delta ${formatMiB(apiRssDelta)} exceeded bound ${formatMiB(maxApiRssDeltaBytes)}`,
          );
          assertCondition(
            telemetry.hostRssPeakBytes <= maxHostRssBytes,
            `host proof script peak RSS ${formatMiB(telemetry.hostRssPeakBytes)} exceeded bound ${formatMiB(maxHostRssBytes)}`,
          );
        },
      );

      await runner.step(
        'happy',
        `POST /videos/:id/uploads/complete assembles ${plan.partCount} parts and enqueues processing (202)`,
        async () => {
          assertCondition(owner !== null, 'missing owner session');
          const allParts = [...resumedParts, ...remainingParts];
          assertCondition(
            allParts.length === plan.partCount,
            `expected ${plan.partCount} parts for complete, got ${allParts.length}`,
          );

          const res = await apiRequest<CompleteResponse>(
            `/videos/${videoId}/uploads/complete`,
            {
              method: 'POST',
              token: owner.accessToken,
              body: { parts: allParts },
            },
          );
          assertStatus(res.status, 202, 'complete large multipart upload', res.data);
          assertCondition(
            res.data.status === 'PROCESSING' || res.data.status === 'READY',
            `unexpected status after complete: ${res.data.status}`,
          );
          uploadCompleted = true;
        },
      );

      await runner.step(
        'happy',
        'Wait for real video-worker Range-seeking ffprobe + ffmpeg thumbnail to mark video READY',
        async () => {
          assertCondition(owner !== null, 'missing owner session');
          const startedAt = performance.now();
          const deadline = Date.now() + workerTimeoutMs;
          let latest: VideoStatusResponse | null = null;

          while (Date.now() < deadline) {
            if (abortController.signal.aborted) {
              throw new Error('Aborted while polling video-worker status');
            }
            const res = await apiRequest<VideoStatusResponse>(
              `/videos/${videoId}/status`,
              { token: owner.accessToken },
            );
            assertStatus(res.status, 200, 'poll video status', res.data);
            latest = res.data;

            if (latest.status === 'READY') {
              break;
            }
            if (latest.status === 'FAILED') {
              throw new Error(
                `video-worker marked video FAILED: ${latest.processingError}`,
              );
            }
            await sleep(500);
          }

          assertCondition(
            latest !== null && latest.status === 'READY',
            `timed out after ${workerTimeoutMs}ms waiting for READY (last=${latest?.status})`,
          );
          assertCondition(
            latest.fileSize === proofSizeBytes,
            `expected persisted bigint fileSize=${proofSizeBytes}, got ${latest.fileSize}`,
          );
          assertCondition(
            typeof latest.durationSeconds === 'number' && latest.durationSeconds > 0,
            `expected positive durationSeconds, got ${latest.durationSeconds}`,
          );
          assertCondition(
            latest.width === 320 && latest.height === 180,
            `expected 320x180 dimensions, got ${latest.width}x${latest.height}`,
          );
          assertCondition(
            latest.thumbnailUrl === `/videos/${shortCode}/thumbnail`,
            `unexpected thumbnailUrl: ${latest.thumbnailUrl}`,
          );
          assertCondition(
            latest.streamUrl === `/videos/${shortCode}/stream`,
            `unexpected streamUrl: ${latest.streamUrl}`,
          );
          assertCondition(
            latest.downloadUrl === `/videos/${shortCode}/download`,
            `unexpected downloadUrl: ${latest.downloadUrl}`,
          );
          console.log(
            `       worker: READY in ${Math.round(performance.now() - startedAt)}ms | duration=${latest.durationSeconds}s | ${latest.width}x${latest.height} | fileSize=${latest.fileSize}`,
          );
        },
      );

      await runner.step(
        'happy',
        'Verify public metadata, 206 head+tail streaming, download Content-Length, and JPEG thumbnail',
        async () => {
          const meta = await apiRequest<VideoStatusResponse>(`/videos/${shortCode}`);
          assertStatus(meta.status, 200, 'public video metadata', meta.data);
          assertCondition(
            meta.data.fileSize === proofSizeBytes,
            `public metadata fileSize mismatch: ${meta.data.fileSize} !== ${proofSizeBytes}`,
          );

          const headEnd = 65_535;
          const headRange = await apiRequest(`/videos/${shortCode}/stream`, {
            headers: { Range: `bytes=0-${headEnd}` },
            expectBinary: true,
          });
          assertStatus(headRange.status, 206, 'head byte-range stream');
          assertCondition(
            headRange.headers.get('accept-ranges') === 'bytes',
            'missing Accept-Ranges: bytes',
          );
          assertCondition(
            headRange.headers.get('content-range') ===
              `bytes 0-${headEnd}/${proofSizeBytes}`,
            `unexpected head Content-Range: ${headRange.headers.get('content-range')}`,
          );
          assertCondition(
            headRange.buffer?.byteLength === headEnd + 1,
            `expected ${headEnd + 1} bytes, got ${headRange.buffer?.byteLength}`,
          );
          const prefixCheckLen = Math.min(plan.prefixBuffer.byteLength, headEnd + 1);
          assertCondition(
            headRange.buffer
              .subarray(0, prefixCheckLen)
              .equals(plan.prefixBuffer.subarray(0, prefixCheckLen)),
            'head Range stream bytes did not match uploaded fast-start MP4 + free box header',
          );

          const tailStart = proofSizeBytes - 1024;
          const tailEnd = proofSizeBytes - 1;
          const tailRange = await apiRequest(`/videos/${shortCode}/stream`, {
            headers: { Range: `bytes=${tailStart}-${tailEnd}` },
            expectBinary: true,
          });
          assertStatus(tailRange.status, 206, 'tail byte-range stream');
          assertCondition(
            tailRange.headers.get('content-range') ===
              `bytes ${tailStart}-${tailEnd}/${proofSizeBytes}`,
            `unexpected tail Content-Range: ${tailRange.headers.get('content-range')}`,
          );
          assertCondition(
            tailRange.buffer?.byteLength === 1024 &&
              tailRange.buffer.every((b) => b === 0),
            'tail Range stream bytes did not match trailing free box zeros',
          );

          await verifyStreamingDownloadHeaders(
            shortCode,
            proofSizeBytes,
            plan.prefixBuffer,
          );

          const thumb = await apiRequest(`/videos/${shortCode}/thumbnail`, {
            expectBinary: true,
          });
          assertStatus(thumb.status, 200, 'video thumbnail');
          assertCondition(
            (thumb.headers.get('content-type') ?? '').includes('image/jpeg'),
            `expected image/jpeg, got ${thumb.headers.get('content-type')}`,
          );
          assertCondition(
            (thumb.headers.get('cache-control') ?? '').includes('max-age=86400'),
            `unexpected Cache-Control: ${thumb.headers.get('cache-control')}`,
          );
          assertCondition(
            thumb.buffer !== undefined &&
              thumb.buffer.byteLength > 100 &&
              thumb.buffer[0] === 0xff &&
              thumb.buffer[1] === 0xd8 &&
              thumb.buffer[2] === 0xff,
            'thumbnail response is not a valid JPEG (missing FF D8 FF magic bytes)',
          );
        },
      );
    } finally {
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
      await cleanup();
    }
  },
);
