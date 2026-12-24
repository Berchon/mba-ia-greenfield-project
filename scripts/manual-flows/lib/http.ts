import http from 'node:http';
import https from 'node:https';
import { IS_VERBOSE, sleep } from './runner.ts';

export const API_BASE_URL = (
  process.env.API_BASE_URL ?? 'http://localhost:3000'
).replace(/\/+$/, '');

export const MINIO_HOST_OVERRIDE =
  process.env.MINIO_HOST_OVERRIDE?.trim() || '127.0.0.1';
const AUTO_WAIT_RATE_LIMIT = process.env.FLOW_AUTO_WAIT_429 === '1';

export interface ApiRequestOptions {
  method?: string;
  token?: string;
  body?: unknown;
  headers?: Record<string, string>;
  expectBinary?: boolean;
}

export interface ApiResponse<T = unknown> {
  status: number;
  headers: Headers;
  data: T;
  buffer?: Buffer;
}

export async function apiRequest<T = unknown>(
  path: string,
  options: ApiRequestOptions = {},
): Promise<ApiResponse<T>> {
  const method = options.method ?? 'GET';
  const url = `${API_BASE_URL}${path.startsWith('/') ? path : `/${path}`}`;
  const headers: Record<string, string> = {
    ...(options.headers ?? {}),
  };

  let bodyPayload: string | undefined;
  if (options.body !== undefined) {
    headers['Content-Type'] = headers['Content-Type'] ?? 'application/json';
    bodyPayload = JSON.stringify(options.body);
  }
  if (options.token) {
    headers['Authorization'] = `Bearer ${options.token}`;
  }

  if (IS_VERBOSE) {
    console.log(`       -> ${method} ${url}`);
    if (bodyPayload) {
      console.log(`          req: ${bodyPayload}`);
    }
  }

  let response = await fetch(url, {
    method,
    headers,
    body: bodyPayload,
  });

  if (response.status === 429 && AUTO_WAIT_RATE_LIMIT) {
    const retryAfterSec = Number(response.headers.get('retry-after') ?? '60');
    const waitSec = Number.isFinite(retryAfterSec) && retryAfterSec > 0 ? retryAfterSec + 1 : 61;
    console.log(
      `       [rate-limit] 429 on ${method} ${path} — waiting ${waitSec}s for throttle window...`,
    );
    await sleep(waitSec * 1000);
    response = await fetch(url, {
      method,
      headers,
      body: bodyPayload,
    });
  }

  if (options.expectBinary) {
    const arrayBuffer = await response.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);
    if (IS_VERBOSE) {
      console.log(
        `       <- ${response.status} (${buffer.byteLength} bytes, content-type=${response.headers.get('content-type') ?? 'none'})`,
      );
    }
    return {
      status: response.status,
      headers: response.headers,
      data: undefined as T,
      buffer,
    };
  }

  const rawText = await response.text();
  let parsed: unknown = null;
  if (rawText.length > 0) {
    try {
      parsed = JSON.parse(rawText);
    } catch {
      parsed = rawText;
    }
  }

  if (IS_VERBOSE) {
    const preview =
      parsed === null
        ? '<empty>'
        : typeof parsed === 'string'
          ? parsed.slice(0, 200)
          : JSON.stringify(parsed).slice(0, 300);
    console.log(`       <- ${response.status} ${preview}`);
  }

  return {
    status: response.status,
    headers: response.headers,
    data: parsed as T,
  };
}

export interface PresignedUploadResult {
  status: number;
  etag: string;
  body: string;
}

/**
 * Performs a direct HTTP PUT to an S3/MinIO presigned URL.
 *
 * With STORAGE_PUBLIC_ENDPOINT=http://minio.localhost:9000 (RFC 6761), host
 * scripts upload directly without Host-header spoofing. Fallback routing with
 * Host preservation is retained only when the URL targets Docker-internal
 * "minio" or when MINIO_HOST_OVERRIDE is explicitly set (e.g., legacy Linux
 * NSS environments without *.localhost resolution).
 */
export async function uploadToPresignedUrl(
  presignedUrl: string,
  payload: Buffer,
  contentType = 'application/octet-stream',
): Promise<PresignedUploadResult> {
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

  if (IS_VERBOSE) {
    const routingNote = needsHostHeader
      ? `via ${connectHost}:${connectPort}, Host=${parsed.host}, `
      : '';
    console.log(
      `       -> PUT ${parsed.origin}${parsed.pathname} (${routingNote}${payload.byteLength} bytes)`,
    );
  }

  return new Promise<PresignedUploadResult>((resolve, reject) => {
    const transport = isHttps ? https : http;
    const headers: Record<string, string> = {
      'Content-Type': contentType,
      'Content-Length': String(payload.byteLength),
    };
    if (needsHostHeader) {
      headers.Host = parsed.host;
    }

    const req = transport.request(
      {
        hostname: connectHost,
        port: connectPort,
        method: 'PUT',
        path: `${parsed.pathname}${parsed.search}`,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8');
          const rawEtag = res.headers.etag ?? '';
          const etag = Array.isArray(rawEtag) ? rawEtag[0] : rawEtag;
          if (IS_VERBOSE) {
            console.log(`       <- ${res.statusCode ?? 0} ETag=${etag}`);
          }
          resolve({
            status: res.statusCode ?? 0,
            etag,
            body,
          });
        });
      },
    );
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

export async function ensureApiReachable(): Promise<void> {
  try {
    const res = await fetch(API_BASE_URL);
    if (!res.ok) {
      throw new Error(`Unexpected status ${res.status}`);
    }
  } catch (err: unknown) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(
      `NestJS API is not reachable at ${API_BASE_URL} (${detail}). Run 'make up' first.`,
    );
  }
}
