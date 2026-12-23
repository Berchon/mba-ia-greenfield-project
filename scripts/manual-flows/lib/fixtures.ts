import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { apiRequest } from './http.ts';
import { extractTokenFromEmail, waitForEmail } from './mailpit.ts';
import { assertStatus } from './runner.ts';

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../..',
);
const SAMPLE_VIDEO_CACHE_PATH = path.join(
  os.tmpdir(),
  'streamtube-manual-flow-sample.mp4',
);

export function uniqueEmail(prefix: string): string {
  const suffix = `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  return `${prefix}-${suffix}@streamtube.test`;
}

export interface ConfirmedUserSession {
  id: string;
  email: string;
  password: string;
  accessToken: string;
  refreshToken: string;
}

/**
 * Helper to provision a fresh confirmed + authenticated user through the real API + Mailpit.
 */
export async function createConfirmedUserAndLogin(
  prefix: string,
  password = 'ValidPass123!',
): Promise<ConfirmedUserSession> {
  const email = uniqueEmail(prefix);

  const reg = await apiRequest<{ id: string; email: string }>('/auth/register', {
    method: 'POST',
    body: { email, password },
  });
  assertStatus(reg.status, 201, `register ${email}`, reg.data);

  const mail = await waitForEmail(email, { subjectIncludes: 'confirm' });
  const token = extractTokenFromEmail(mail, '/auth/confirm-email');

  const confirm = await apiRequest(
    `/auth/confirm-email?token=${encodeURIComponent(token)}`,
  );
  assertStatus(confirm.status, 204, `confirm ${email}`, confirm.data);

  const login = await apiRequest<{
    access_token: string;
    refresh_token: string;
  }>('/auth/login', {
    method: 'POST',
    body: { email, password },
  });
  assertStatus(login.status, 200, `login ${email}`, login.data);

  return {
    id: reg.data.id,
    email,
    password,
    accessToken: login.data.access_token,
    refreshToken: login.data.refresh_token,
  };
}

/**
 * Generates (and caches in /tmp) a tiny valid 2-second 320x180 H.264 MP4 clip
 * using ffmpeg inside the nestjs-api container (or host ffmpeg if installed).
 */
export function getSampleMp4Buffer(): Buffer {
  if (fs.existsSync(SAMPLE_VIDEO_CACHE_PATH)) {
    const cached = fs.readFileSync(SAMPLE_VIDEO_CACHE_PATH);
    if (cached.byteLength > 1024) {
      return cached;
    }
  }

  let buffer: Buffer;
  const localOut = `${SAMPLE_VIDEO_CACHE_PATH}.tmp.mp4`;
  const containerOut = '/tmp/streamtube-manual-flow-sample.mp4';
  const ffmpegInputArgs = [
    '-y',
    '-hide_banner',
    '-loglevel',
    'error',
    '-f',
    'lavfi',
    '-i',
    'testsrc=duration=2:size=320x180:rate=15',
    '-c:v',
    'libx264',
    '-pix_fmt',
    'yuv420p',
    '-movflags',
    '+faststart',
  ];

  try {
    execFileSync('ffmpeg', [...ffmpegInputArgs, localOut], {
      maxBuffer: 10 * 1024 * 1024,
    });
    buffer = fs.readFileSync(localOut);
    fs.rmSync(localOut, { force: true });
  } catch {
    const composeFile = path.join(REPO_ROOT, 'nestjs-project', 'compose.yaml');
    execFileSync(
      'docker',
      [
        'compose',
        '-f',
        composeFile,
        'exec',
        '-T',
        'nestjs-api',
        'ffmpeg',
        ...ffmpegInputArgs,
        containerOut,
      ],
      { maxBuffer: 10 * 1024 * 1024 },
    );
    buffer = execFileSync(
      'docker',
      [
        'compose',
        '-f',
        composeFile,
        'exec',
        '-T',
        'nestjs-api',
        'cat',
        containerOut,
      ],
      { maxBuffer: 10 * 1024 * 1024 },
    );
  }

  if (buffer.byteLength < 1024) {
    throw new Error('Generated sample MP4 is unexpectedly small');
  }

  fs.writeFileSync(SAMPLE_VIDEO_CACHE_PATH, buffer);
  return buffer;
}

/**
 * Returns non-video bytes disguised as an MP4 file to trigger permanent worker failure.
 */
export function getCorruptedMp4Buffer(): Buffer {
  return Buffer.concat([
    Buffer.from('NOT-A-VALID-MP4-HEADER-STREAMTUBE-TEST\n', 'utf8'),
    crypto.randomBytes(4096),
  ]);
}
