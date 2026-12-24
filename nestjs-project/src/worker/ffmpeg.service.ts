import * as childProcess from 'node:child_process';
import type { ExecFileException } from 'node:child_process';
import { Inject, Injectable, Logger } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import queueConfig from '../config/queue.config';

const FFPROBE_MAX_BUFFER_BYTES = 2 * 1024 * 1024;
const FFMPEG_MAX_BUFFER_BYTES = 10 * 1024 * 1024;
const MAX_ERROR_MESSAGE_LENGTH = 500;
const THUMBNAIL_SCALE_FILTER =
  'scale=w=min(1280\\,iw):h=min(720\\,ih):force_original_aspect_ratio=decrease';

export const MEDIA_PROTOCOL_WHITELIST = 'http,https,tcp,tls';
export const MEDIA_FORMAT_WHITELIST = 'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm';
export const MEDIA_INPUT_RESTRICTION_ARGS = [
  '-protocol_whitelist',
  MEDIA_PROTOCOL_WHITELIST,
  '-format_whitelist',
  MEDIA_FORMAT_WHITELIST,
] as const;

const TRANSIENT_ERRNO_CODES = new Set([
  'ENOENT',
  'EACCES',
  'EAGAIN',
  'EMFILE',
  'ENFILE',
  'ENOMEM',
  'ETIMEDOUT',
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EAI_AGAIN',
]);

const HTTP_404_PATTERN = /(?:server returned 404|http error 404)/i;

const TRANSIENT_STDERR_PATTERN =
  /(?:server returned 5xx|server returned 403|server returned 408|server returned 429|http error (?:5\d\d|403|408|429)|connection refused|connection reset|connection timed out|operation timed out|broken pipe|temporary failure in name resolution|failed to resolve hostname|network is unreachable|no route to host|input\/output error|could not resolve host)/i;

export interface VideoProbeResult {
  durationSeconds: number;
  width: number;
  height: number;
}

interface FfprobeStream {
  codec_type?: string;
  width?: number;
  height?: number;
  duration?: string | number;
  disposition?: {
    attached_pic?: number;
  };
}

interface FfprobeOutput {
  streams?: FfprobeStream[];
  format?: {
    duration?: string | number;
  };
}

export class PermanentMediaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PermanentMediaError';
  }
}

export class TransientMediaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TransientMediaError';
  }
}

export function computeThumbnailSeekSeconds(durationSeconds: number): number {
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    return 0;
  }
  return Math.min(5, durationSeconds * 0.1);
}

export function sanitizeMediaErrorMessage(message: string): string {
  const redacted = message.replace(
    /(https?:\/\/[^\s"'?]+)\?[^\s"']+?(?=(?::(?:\s|$))|\s|$|["'])/gi,
    '$1?[redacted]',
  );
  const collapsed = redacted.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= MAX_ERROR_MESSAGE_LENGTH) {
    return collapsed;
  }
  return `${collapsed.slice(0, MAX_ERROR_MESSAGE_LENGTH - 3)}...`;
}

function parsePositiveNumber(
  value: string | number | undefined,
): number | null {
  if (value === undefined || value === null) {
    return null;
  }
  const parsed = typeof value === 'number' ? value : Number.parseFloat(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function isValidJpegBuffer(buffer: Buffer): boolean {
  return buffer.length >= 4 && buffer[0] === 0xff && buffer[1] === 0xd8;
}

@Injectable()
export class FfmpegService {
  private readonly logger = new Logger(FfmpegService.name);

  constructor(
    @Inject(queueConfig.KEY)
    private readonly config: ConfigType<typeof queueConfig>,
  ) {}

  async probeVideo(url: string): Promise<VideoProbeResult> {
    const args = [
      '-v',
      'error',
      ...MEDIA_INPUT_RESTRICTION_ARGS,
      '-print_format',
      'json',
      '-show_format',
      '-show_streams',
      url,
    ];

    const stdout = await this.execText('ffprobe', args);

    let parsed: FfprobeOutput;
    try {
      parsed = JSON.parse(stdout) as FfprobeOutput;
    } catch {
      throw new PermanentMediaError('Failed to parse ffprobe JSON output');
    }

    const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
    const videoStream = streams.find(
      (stream) =>
        stream.codec_type === 'video' && stream.disposition?.attached_pic !== 1,
    );

    if (!videoStream) {
      throw new PermanentMediaError(
        'No valid video stream found in media file',
      );
    }

    const width = videoStream.width;
    const height = videoStream.height;
    if (
      typeof width !== 'number' ||
      !Number.isInteger(width) ||
      width <= 0 ||
      typeof height !== 'number' ||
      !Number.isInteger(height) ||
      height <= 0
    ) {
      throw new PermanentMediaError('Invalid or missing video dimensions');
    }

    const durationSeconds =
      parsePositiveNumber(parsed.format?.duration) ??
      parsePositiveNumber(videoStream.duration);

    if (durationSeconds === null) {
      throw new PermanentMediaError('Invalid or missing video duration');
    }

    return {
      durationSeconds,
      width,
      height,
    };
  }

  async generateThumbnail(
    url: string,
    durationSeconds: number,
  ): Promise<Buffer> {
    const primarySeek = computeThumbnailSeekSeconds(durationSeconds);

    if (primarySeek === 0) {
      const buffer = await this.captureFrame(url, 0);
      if (!isValidJpegBuffer(buffer)) {
        throw new PermanentMediaError(
          'Failed to generate valid JPEG thumbnail',
        );
      }
      return buffer;
    }

    try {
      const primaryBuffer = await this.captureFrame(url, primarySeek);
      if (isValidJpegBuffer(primaryBuffer)) {
        return primaryBuffer;
      }
      this.logger.warn(
        `Thumbnail capture at ${primarySeek.toFixed(3)}s produced invalid or empty JPEG output; falling back to 0s`,
      );
    } catch (err) {
      if (err instanceof TransientMediaError) {
        throw err;
      }
      this.logger.warn(
        `Thumbnail capture at ${primarySeek.toFixed(3)}s failed (${sanitizeMediaErrorMessage(err instanceof Error ? err.message : String(err))}); falling back to 0s`,
      );
    }

    const fallbackBuffer = await this.captureFrame(url, 0);
    if (!isValidJpegBuffer(fallbackBuffer)) {
      throw new PermanentMediaError(
        'Failed to generate valid JPEG thumbnail even at 0s fallback',
      );
    }

    return fallbackBuffer;
  }

  private async captureFrame(
    url: string,
    seekSeconds: number,
  ): Promise<Buffer> {
    const args = [
      '-v',
      'error',
      ...MEDIA_INPUT_RESTRICTION_ARGS,
      '-ss',
      seekSeconds.toFixed(3),
      '-i',
      url,
      '-frames:v',
      '1',
      '-vf',
      THUMBNAIL_SCALE_FILTER,
      '-q:v',
      '2',
      '-f',
      'image2pipe',
      '-vcodec',
      'mjpeg',
      'pipe:1',
    ];

    return this.execBuffer('ffmpeg', args);
  }

  private execText(binary: 'ffprobe', args: string[]): Promise<string> {
    return new Promise((resolve, reject) => {
      childProcess.execFile(
        binary,
        args,
        {
          encoding: 'utf8',
          timeout: this.config.ffmpegTimeoutMs,
          maxBuffer: FFPROBE_MAX_BUFFER_BYTES,
        },
        (err, stdout, stderr) => {
          if (err) {
            reject(this.classifyProcessError(binary, err, stderr));
            return;
          }
          resolve(stdout);
        },
      );
    });
  }

  private execBuffer(binary: 'ffmpeg', args: string[]): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      childProcess.execFile(
        binary,
        args,
        {
          encoding: 'buffer',
          timeout: this.config.ffmpegTimeoutMs,
          maxBuffer: FFMPEG_MAX_BUFFER_BYTES,
        },
        (err, stdout, stderr) => {
          if (err) {
            const stderrText = Buffer.isBuffer(stderr)
              ? stderr.toString('utf8')
              : String(stderr ?? '');
            reject(this.classifyProcessError(binary, err, stderrText));
            return;
          }
          resolve(Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout));
        },
      );
    });
  }

  private classifyProcessError(
    binary: 'ffprobe' | 'ffmpeg',
    err: ExecFileException,
    stderrText: string,
  ): PermanentMediaError | TransientMediaError {
    const detail = sanitizeMediaErrorMessage(stderrText || err.message);

    if (err.killed || err.signal || err.code === 'ETIMEDOUT') {
      return new TransientMediaError(
        `${binary} timed out or was terminated (${err.signal ?? err.code ?? 'killed'})`,
      );
    }

    if (typeof err.code === 'string' && TRANSIENT_ERRNO_CODES.has(err.code)) {
      return new TransientMediaError(
        `${binary} execution error (${err.code}): ${detail}`,
      );
    }

    if (HTTP_404_PATTERN.test(stderrText)) {
      return new PermanentMediaError(
        'Source video object not found in storage',
      );
    }

    if (TRANSIENT_STDERR_PATTERN.test(stderrText)) {
      return new TransientMediaError(`${binary} transient error: ${detail}`);
    }

    return new PermanentMediaError(
      detail.length > 0
        ? `${binary} failed to process media: ${detail}`
        : `${binary} exited with non-zero status`,
    );
  }
}
