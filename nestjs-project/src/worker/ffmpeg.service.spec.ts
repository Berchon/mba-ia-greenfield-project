import * as childProcess from 'node:child_process';
import type { ExecFileException } from 'node:child_process';
import { Test, TestingModule } from '@nestjs/testing';
import queueConfig from '../config/queue.config';
import {
  computeThumbnailSeekSeconds,
  FfmpegService,
  MEDIA_INPUT_RESTRICTION_ARGS,
  PermanentMediaError,
  sanitizeMediaErrorMessage,
  TransientMediaError,
} from './ffmpeg.service';

jest.mock('node:child_process', () => ({
  execFile: jest.fn(),
}));

const VALID_JPEG_BUFFER = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);

type ExecFileCallback = (
  error: ExecFileException | null,
  stdout: string | Buffer,
  stderr: string | Buffer,
) => void;

describe('FfmpegService', () => {
  let service: FfmpegService;
  const execFileSpy = childProcess.execFile as unknown as jest.Mock;

  beforeEach(async () => {
    execFileSpy.mockReset();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        FfmpegService,
        {
          provide: queueConfig.KEY,
          useValue: {
            host: 'redis',
            port: 6379,
            workerConcurrency: 2,
            ffmpegTimeoutMs: 15000,
          },
        },
      ],
    }).compile();

    service = module.get(FfmpegService);
  });

  afterEach(() => {
    execFileSpy.mockReset();
  });

  describe('computeThumbnailSeekSeconds', () => {
    it('returns min(5, duration * 0.1) for positive durations and 0 for invalid values', () => {
      expect(computeThumbnailSeekSeconds(120)).toBe(5);
      expect(computeThumbnailSeekSeconds(50)).toBe(5);
      expect(computeThumbnailSeekSeconds(20)).toBe(2);
      expect(computeThumbnailSeekSeconds(3)).toBeCloseTo(0.3, 6);
      expect(computeThumbnailSeekSeconds(0)).toBe(0);
      expect(computeThumbnailSeekSeconds(-4)).toBe(0);
      expect(computeThumbnailSeekSeconds(Number.NaN)).toBe(0);
    });
  });

  describe('sanitizeMediaErrorMessage', () => {
    it('redacts presigned URL query strings and truncates overly long errors', () => {
      const raw =
        'http://minio:9000/videos/c/v/original.mp4?X-Amz-Signature=secret123&X-Amz-Credential=abc: Invalid data';
      const sanitized = sanitizeMediaErrorMessage(raw);
      expect(sanitized).toBe(
        'http://minio:9000/videos/c/v/original.mp4?[redacted]: Invalid data',
      );
      expect(sanitized).not.toContain('secret123');

      const longInput = 'x'.repeat(600);
      const truncated = sanitizeMediaErrorMessage(longInput);
      expect(truncated).toHaveLength(500);
      expect(truncated.endsWith('...')).toBe(true);
    });
  });

  describe('probeVideo', () => {
    it('parses duration, width, and height from ffprobe JSON ignoring attached pictures', async () => {
      const ffprobeJson = JSON.stringify({
        streams: [
          {
            codec_type: 'video',
            width: 500,
            height: 500,
            disposition: { attached_pic: 1 },
          },
          { codec_type: 'audio' },
          {
            codec_type: 'video',
            width: 1920,
            height: 1080,
            disposition: { attached_pic: 0 },
          },
        ],
        format: { duration: '42.750000' },
      });

      execFileSpy.mockImplementation(
        (
          _file: string,
          _args: readonly string[],
          _opts: unknown,
          cb: ExecFileCallback,
        ) => {
          cb(null, ffprobeJson, '');
          return {} as childProcess.ChildProcess;
        },
      );

      const result = await service.probeVideo(
        'http://minio:9000/videos/ch/vid/original.mp4?sig=1',
      );

      expect(result).toEqual({
        durationSeconds: 42.75,
        width: 1920,
        height: 1080,
      });
      expect(execFileSpy).toHaveBeenCalledWith(
        'ffprobe',
        [
          '-v',
          'error',
          ...MEDIA_INPUT_RESTRICTION_ARGS,
          '-print_format',
          'json',
          '-show_format',
          '-show_streams',
          'http://minio:9000/videos/ch/vid/original.mp4?sig=1',
        ],
        expect.objectContaining({
          encoding: 'utf8',
          timeout: 15000,
        }),
        expect.any(Function),
      );
    });

    it('falls back to video stream duration when format duration is missing', async () => {
      const ffprobeJson = JSON.stringify({
        streams: [
          {
            codec_type: 'video',
            width: 1280,
            height: 720,
            duration: '9.5',
          },
        ],
        format: {},
      });

      execFileSpy.mockImplementation(
        (
          _file: string,
          _args: readonly string[],
          _opts: unknown,
          cb: ExecFileCallback,
        ) => {
          cb(null, ffprobeJson, '');
          return {} as childProcess.ChildProcess;
        },
      );

      const result = await service.probeVideo('http://minio:9000/v.webm');
      expect(result).toEqual({
        durationSeconds: 9.5,
        width: 1280,
        height: 720,
      });
    });

    it('throws PermanentMediaError when media has no video stream', async () => {
      const audioOnlyJson = JSON.stringify({
        streams: [{ codec_type: 'audio' }],
        format: { duration: '12.0' },
      });

      execFileSpy.mockImplementation(
        (
          _file: string,
          _args: readonly string[],
          _opts: unknown,
          cb: ExecFileCallback,
        ) => {
          cb(null, audioOnlyJson, '');
          return {} as childProcess.ChildProcess;
        },
      );

      await expect(
        service.probeVideo('http://minio:9000/audio.mp4'),
      ).rejects.toThrow(PermanentMediaError);
    });

    it('throws PermanentMediaError on invalid JSON, invalid dimensions, or missing duration', async () => {
      execFileSpy.mockImplementationOnce(
        (
          _file: string,
          _args: readonly string[],
          _opts: unknown,
          cb: ExecFileCallback,
        ) => {
          cb(null, 'not-json', '');
          return {} as childProcess.ChildProcess;
        },
      );
      await expect(
        service.probeVideo('http://minio:9000/bad.mp4'),
      ).rejects.toThrow(PermanentMediaError);

      execFileSpy.mockImplementationOnce(
        (
          _file: string,
          _args: readonly string[],
          _opts: unknown,
          cb: ExecFileCallback,
        ) => {
          cb(
            null,
            JSON.stringify({
              streams: [{ codec_type: 'video', width: 0, height: 720 }],
              format: { duration: '5.0' },
            }),
            '',
          );
          return {} as childProcess.ChildProcess;
        },
      );
      await expect(
        service.probeVideo('http://minio:9000/bad-dim.mp4'),
      ).rejects.toThrow(PermanentMediaError);

      execFileSpy.mockImplementationOnce(
        (
          _file: string,
          _args: readonly string[],
          _opts: unknown,
          cb: ExecFileCallback,
        ) => {
          cb(
            null,
            JSON.stringify({
              streams: [{ codec_type: 'video', width: 640, height: 360 }],
              format: { duration: 'N/A' },
            }),
            '',
          );
          return {} as childProcess.ChildProcess;
        },
      );
      await expect(
        service.probeVideo('http://minio:9000/no-dur.mp4'),
      ).rejects.toThrow(PermanentMediaError);
    });

    it('classifies corrupt media and HTTP 404 as PermanentMediaError', async () => {
      const corruptErr = Object.assign(new Error('Command failed'), {
        code: 1,
      }) as ExecFileException;

      execFileSpy.mockImplementationOnce(
        (
          _file: string,
          _args: readonly string[],
          _opts: unknown,
          cb: ExecFileCallback,
        ) => {
          cb(
            corruptErr,
            '',
            'http://minio:9000/videos/a.mp4?X-Amz-Signature=secret: Invalid data found when processing input',
          );
          return {} as childProcess.ChildProcess;
        },
      );

      let capturedError: unknown;
      try {
        await service.probeVideo(
          'http://minio:9000/videos/a.mp4?X-Amz-Signature=secret',
        );
      } catch (err) {
        capturedError = err;
      }
      expect(capturedError).toBeInstanceOf(PermanentMediaError);
      expect((capturedError as Error).message).not.toContain('secret');
      expect((capturedError as Error).message).toContain('?[redacted]');

      execFileSpy.mockImplementationOnce(
        (
          _file: string,
          _args: readonly string[],
          _opts: unknown,
          cb: ExecFileCallback,
        ) => {
          cb(corruptErr, '', '[http @ 0x1] HTTP error 404 Not Found');
          return {} as childProcess.ChildProcess;
        },
      );

      await expect(
        service.probeVideo('http://minio:9000/videos/missing.mp4'),
      ).rejects.toThrow(PermanentMediaError);
    });

    it('classifies process timeout, spawn errors, and HTTP 5xx/network errors as TransientMediaError', async () => {
      const timeoutErr = Object.assign(new Error('Timed out'), {
        killed: true,
        signal: 'SIGTERM' as NodeJS.Signals,
      }) as ExecFileException;

      execFileSpy.mockImplementationOnce(
        (
          _file: string,
          _args: readonly string[],
          _opts: unknown,
          cb: ExecFileCallback,
        ) => {
          cb(timeoutErr, '', '');
          return {} as childProcess.ChildProcess;
        },
      );
      await expect(
        service.probeVideo('http://minio:9000/slow.mp4'),
      ).rejects.toThrow(TransientMediaError);

      const spawnErr = Object.assign(new Error('spawn ffprobe ENOENT'), {
        code: 'ENOENT',
      }) as ExecFileException;

      execFileSpy.mockImplementationOnce(
        (
          _file: string,
          _args: readonly string[],
          _opts: unknown,
          cb: ExecFileCallback,
        ) => {
          cb(spawnErr, '', '');
          return {} as childProcess.ChildProcess;
        },
      );
      await expect(
        service.probeVideo('http://minio:9000/v.mp4'),
      ).rejects.toThrow(TransientMediaError);

      const exitErr = Object.assign(new Error('Command failed'), {
        code: 1,
      }) as ExecFileException;

      execFileSpy.mockImplementationOnce(
        (
          _file: string,
          _args: readonly string[],
          _opts: unknown,
          cb: ExecFileCallback,
        ) => {
          cb(exitErr, '', '[http @ 0x1] HTTP error 503 Service Unavailable');
          return {} as childProcess.ChildProcess;
        },
      );
      await expect(
        service.probeVideo('http://minio:9000/v.mp4'),
      ).rejects.toThrow(TransientMediaError);
    });
  });

  describe('generateThumbnail', () => {
    it('seeks to min(5, duration * 0.1) and returns JPEG buffer', async () => {
      execFileSpy.mockImplementation(
        (
          _file: string,
          _args: readonly string[],
          _opts: unknown,
          cb: ExecFileCallback,
        ) => {
          cb(null, VALID_JPEG_BUFFER, Buffer.alloc(0));
          return {} as childProcess.ChildProcess;
        },
      );

      const result = await service.generateThumbnail(
        'http://minio:9000/videos/clip.mp4',
        120,
      );

      expect(result).toEqual(VALID_JPEG_BUFFER);
      expect(execFileSpy).toHaveBeenCalledTimes(1);
      expect(execFileSpy).toHaveBeenCalledWith(
        'ffmpeg',
        expect.arrayContaining([
          ...MEDIA_INPUT_RESTRICTION_ARGS,
          '-ss',
          '5.000',
          '-frames:v',
          '1',
          'pipe:1',
        ]),
        expect.objectContaining({
          encoding: 'buffer',
          timeout: 15000,
        }),
        expect.any(Function),
      );
    });

    it('falls back to 0s when primary seek produces empty output', async () => {
      execFileSpy
        .mockImplementationOnce(
          (
            _file: string,
            _args: readonly string[],
            _opts: unknown,
            cb: ExecFileCallback,
          ) => {
            cb(null, Buffer.alloc(0), Buffer.alloc(0));
            return {} as childProcess.ChildProcess;
          },
        )
        .mockImplementationOnce(
          (
            _file: string,
            _args: readonly string[],
            _opts: unknown,
            cb: ExecFileCallback,
          ) => {
            cb(null, VALID_JPEG_BUFFER, Buffer.alloc(0));
            return {} as childProcess.ChildProcess;
          },
        );

      const result = await service.generateThumbnail(
        'http://minio:9000/videos/short.mp4',
        2,
      );

      expect(result).toEqual(VALID_JPEG_BUFFER);
      expect(execFileSpy).toHaveBeenCalledTimes(2);
      const firstCallArgs = (execFileSpy.mock.calls as unknown[][])[0][1];
      const secondCallArgs = (execFileSpy.mock.calls as unknown[][])[1][1];
      expect(firstCallArgs).toEqual(expect.arrayContaining(['-ss', '0.200']));
      expect(secondCallArgs).toEqual(expect.arrayContaining(['-ss', '0.000']));
    });

    it('falls back to 0s when primary seek fails with a permanent media error', async () => {
      const seekErr = Object.assign(new Error('Command failed'), {
        code: 1,
      }) as ExecFileException;

      execFileSpy
        .mockImplementationOnce(
          (
            _file: string,
            _args: readonly string[],
            _opts: unknown,
            cb: ExecFileCallback,
          ) => {
            cb(seekErr, Buffer.alloc(0), Buffer.from('Output file is empty'));
            return {} as childProcess.ChildProcess;
          },
        )
        .mockImplementationOnce(
          (
            _file: string,
            _args: readonly string[],
            _opts: unknown,
            cb: ExecFileCallback,
          ) => {
            cb(null, VALID_JPEG_BUFFER, Buffer.alloc(0));
            return {} as childProcess.ChildProcess;
          },
        );

      const result = await service.generateThumbnail(
        'http://minio:9000/videos/short.mp4',
        1.5,
      );

      expect(result).toEqual(VALID_JPEG_BUFFER);
      expect(execFileSpy).toHaveBeenCalledTimes(2);
    });

    it('rethrows TransientMediaError immediately without falling back to 0s', async () => {
      const timeoutErr = Object.assign(new Error('Timed out'), {
        killed: true,
        signal: 'SIGTERM' as NodeJS.Signals,
      }) as ExecFileException;

      execFileSpy.mockImplementationOnce(
        (
          _file: string,
          _args: readonly string[],
          _opts: unknown,
          cb: ExecFileCallback,
        ) => {
          cb(timeoutErr, Buffer.alloc(0), Buffer.alloc(0));
          return {} as childProcess.ChildProcess;
        },
      );

      await expect(
        service.generateThumbnail('http://minio:9000/videos/slow.mp4', 30),
      ).rejects.toThrow(TransientMediaError);
      expect(execFileSpy).toHaveBeenCalledTimes(1);
    });

    it('throws PermanentMediaError when 0s fallback also yields invalid output', async () => {
      execFileSpy.mockImplementation(
        (
          _file: string,
          _args: readonly string[],
          _opts: unknown,
          cb: ExecFileCallback,
        ) => {
          cb(null, Buffer.from('not-a-jpeg'), Buffer.alloc(0));
          return {} as childProcess.ChildProcess;
        },
      );

      await expect(
        service.generateThumbnail('http://minio:9000/videos/bad.mp4', 10),
      ).rejects.toThrow(PermanentMediaError);
      expect(execFileSpy).toHaveBeenCalledTimes(2);
    });
  });
});
