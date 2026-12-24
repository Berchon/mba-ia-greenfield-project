import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { ConfigModule, type ConfigType } from '@nestjs/config';
import { Test, type TestingModule } from '@nestjs/testing';
import { envValidationSchema } from '../config/env.validation';
import queueConfig from '../config/queue.config';
import storageConfig from '../config/storage.config';
import { StorageModule } from '../storage/storage.module';
import { StorageService } from '../storage/storage.service';
import { FfmpegService, PermanentMediaError } from './ffmpeg.service';

const execFileAsync = promisify(execFile);

async function generateLavfiMp4(
  dir: string,
  filename: string,
  durationSeconds: number,
  width: number,
  height: number,
): Promise<string> {
  const outputPath = join(dir, filename);
  await execFileAsync(
    'ffmpeg',
    [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      `testsrc=duration=${durationSeconds}:size=${width}x${height}:rate=25`,
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-movflags',
      '+faststart',
      '-y',
      outputPath,
    ],
    { timeout: 15000 },
  );
  return outputPath;
}

async function probeJpegBufferDimensions(
  dir: string,
  name: string,
  jpeg: Buffer,
): Promise<{ width: number; height: number; codecName: string }> {
  const imagePath = join(dir, name);
  await writeFile(imagePath, jpeg);
  const { stdout } = await execFileAsync(
    'ffprobe',
    ['-v', 'error', '-print_format', 'json', '-show_streams', imagePath],
    { timeout: 10000 },
  );
  const parsed = JSON.parse(stdout) as {
    streams: Array<{ width: number; height: number; codec_name: string }>;
  };
  const stream = parsed.streams[0];
  return {
    width: stream.width,
    height: stream.height,
    codecName: stream.codec_name,
  };
}

describe('FfmpegService (integration — real ffprobe, ffmpeg, and MinIO presigned URLs)', () => {
  let moduleRef: TestingModule;
  let ffmpegService: FfmpegService;
  let storageService: StorageService;
  let storageCfg: ConfigType<typeof storageConfig>;
  let workDir: string;

  const createdObjects: Array<{ bucket: string; key: string }> = [];

  beforeAll(async () => {
    workDir = await mkdtemp(join(tmpdir(), 'streamtube-ffmpeg-int-'));

    moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          load: [queueConfig, storageConfig],
          validationSchema: envValidationSchema,
          validationOptions: { allowUnknown: true, abortEarly: false },
        }),
        StorageModule,
      ],
      providers: [FfmpegService],
    }).compile();

    ffmpegService = moduleRef.get(FfmpegService);
    storageService = moduleRef.get(StorageService);
    storageCfg = moduleRef.get<ConfigType<typeof storageConfig>>(
      storageConfig.KEY,
    );
  }, 30000);

  afterEach(async () => {
    for (const obj of createdObjects.splice(0)) {
      await storageService.deleteObject(obj).catch(() => undefined);
    }
  });

  afterAll(async () => {
    if (moduleRef) {
      await moduleRef.close();
    }
    if (workDir) {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  async function uploadBufferToMinio(
    body: Buffer,
    keySuffix: string,
  ): Promise<{ key: string; presignedUrl: string }> {
    const key = `ffmpeg-int-${randomUUID()}/${keySuffix}`;
    createdObjects.push({ bucket: storageCfg.videosBucket, key });
    await storageService.putObject({
      bucket: storageCfg.videosBucket,
      key,
      body,
      contentType: 'video/mp4',
      contentLength: body.length,
    });
    const { url } = await storageService.getInternalPresignedGetUrl({
      bucket: storageCfg.videosBucket,
      key,
    });
    return { key, presignedUrl: url };
  }

  async function uploadFixtureToMinio(
    filePath: string,
    keySuffix: string,
  ): Promise<{ key: string; presignedUrl: string }> {
    const body = await readFile(filePath);
    return uploadBufferToMinio(body, keySuffix);
  }

  it('probes a landscape lavfi clip and generates an aspect-preserving <=1280x720 JPEG thumbnail', async () => {
    const mp4Path = await generateLavfiMp4(
      workDir,
      'landscape.mp4',
      6,
      1600,
      900,
    );
    const { presignedUrl } = await uploadFixtureToMinio(
      mp4Path,
      'landscape.mp4',
    );

    const probe = await ffmpegService.probeVideo(presignedUrl);
    expect(probe.width).toBe(1600);
    expect(probe.height).toBe(900);
    expect(probe.durationSeconds).toBeGreaterThanOrEqual(5.8);
    expect(probe.durationSeconds).toBeLessThanOrEqual(6.2);

    const thumbnail = await ffmpegService.generateThumbnail(
      presignedUrl,
      probe.durationSeconds,
    );
    expect(thumbnail.length).toBeGreaterThan(100);
    expect(thumbnail[0]).toBe(0xff);
    expect(thumbnail[1]).toBe(0xd8);
    expect(thumbnail[2]).toBe(0xff);

    const thumbInfo = await probeJpegBufferDimensions(
      workDir,
      'landscape-thumb.jpg',
      thumbnail,
    );
    expect(thumbInfo.codecName).toBe('mjpeg');
    expect(thumbInfo.width).toBe(1280);
    expect(thumbInfo.height).toBe(720);
  }, 20000);

  it('probes a vertical short lavfi clip and preserves vertical aspect ratio within <=1280x720', async () => {
    const mp4Path = await generateLavfiMp4(
      workDir,
      'vertical.mp4',
      2,
      1080,
      1920,
    );
    const { presignedUrl } = await uploadFixtureToMinio(
      mp4Path,
      'vertical.mp4',
    );

    const probe = await ffmpegService.probeVideo(presignedUrl);
    expect(probe.width).toBe(1080);
    expect(probe.height).toBe(1920);
    expect(probe.durationSeconds).toBeGreaterThanOrEqual(1.8);
    expect(probe.durationSeconds).toBeLessThanOrEqual(2.2);

    const thumbnail = await ffmpegService.generateThumbnail(
      presignedUrl,
      probe.durationSeconds,
    );
    expect(thumbnail[0]).toBe(0xff);
    expect(thumbnail[1]).toBe(0xd8);

    const thumbInfo = await probeJpegBufferDimensions(
      workDir,
      'vertical-thumb.jpg',
      thumbnail,
    );
    expect(thumbInfo.codecName).toBe('mjpeg');
    expect(thumbInfo.width).toBeLessThanOrEqual(1280);
    expect(thumbInfo.height).toBe(720);
    expect(thumbInfo.width).toBe(405);
  }, 20000);

  it('does not upscale clips already smaller than 1280x720 when generating thumbnails', async () => {
    const mp4Path = await generateLavfiMp4(workDir, 'small.mp4', 1, 640, 360);
    const { presignedUrl } = await uploadFixtureToMinio(mp4Path, 'small.mp4');

    const probe = await ffmpegService.probeVideo(presignedUrl);
    expect(probe.width).toBe(640);
    expect(probe.height).toBe(360);

    const thumbnail = await ffmpegService.generateThumbnail(
      presignedUrl,
      probe.durationSeconds,
    );
    const thumbInfo = await probeJpegBufferDimensions(
      workDir,
      'small-thumb.jpg',
      thumbnail,
    );
    expect(thumbInfo.width).toBe(640);
    expect(thumbInfo.height).toBe(360);
  }, 15000);

  it('rejects disguised HLS playlists, ffconcat scripts, and local file paths via protocol/format whitelists', async () => {
    const hlsPayload = Buffer.from(
      [
        '#EXTM3U',
        '#EXT-X-VERSION:3',
        '#EXT-X-TARGETDURATION:10',
        '#EXTINF:10.0,',
        'http://127.0.0.1:1/ssrf-probe.ts',
        '#EXT-X-ENDLIST',
      ].join('\n'),
    );
    const { presignedUrl: hlsUrl } = await uploadBufferToMinio(
      hlsPayload,
      'disguised-hls.mp4',
    );
    await expect(ffmpegService.probeVideo(hlsUrl)).rejects.toThrow(
      PermanentMediaError,
    );

    const concatPayload = Buffer.from(
      "ffconcat version 1.0\nfile 'http://127.0.0.1:1/ssrf-probe.mp4'\n",
    );
    const { presignedUrl: concatUrl } = await uploadBufferToMinio(
      concatPayload,
      'disguised-concat.mp4',
    );
    await expect(ffmpegService.probeVideo(concatUrl)).rejects.toThrow(
      PermanentMediaError,
    );

    const localMp4 = await generateLavfiMp4(workDir, 'local.mp4', 1, 320, 240);
    await expect(ffmpegService.probeVideo(localMp4)).rejects.toThrow(
      PermanentMediaError,
    );
  }, 15000);

  it('rejects corrupt non-video bytes over a real presigned URL with PermanentMediaError and redacts query credentials', async () => {
    const key = `ffmpeg-int-${randomUUID()}/corrupt.mp4`;
    const corruptBytes = Buffer.from(
      'this-is-definitely-not-a-valid-video-container',
    );
    createdObjects.push({ bucket: storageCfg.videosBucket, key });
    await storageService.putObject({
      bucket: storageCfg.videosBucket,
      key,
      body: corruptBytes,
      contentType: 'video/mp4',
      contentLength: corruptBytes.length,
    });

    const { url: presignedUrl } =
      await storageService.getInternalPresignedGetUrl({
        bucket: storageCfg.videosBucket,
        key,
      });
    expect(presignedUrl).toContain('X-Amz-Signature=');
    expect(presignedUrl).toContain('X-Amz-Credential=');

    let probeError: unknown;
    try {
      await ffmpegService.probeVideo(presignedUrl);
    } catch (err) {
      probeError = err;
    }

    expect(probeError).toBeInstanceOf(PermanentMediaError);
    const probeMsg = (probeError as Error).message;
    expect(probeMsg).not.toContain('X-Amz-Signature');
    expect(probeMsg).not.toContain('X-Amz-Credential');
    expect(probeMsg).not.toContain('X-Amz-Date');
    expect(probeMsg).toContain('?[redacted]');

    let thumbError: unknown;
    try {
      await ffmpegService.generateThumbnail(presignedUrl, 5);
    } catch (err) {
      thumbError = err;
    }

    expect(thumbError).toBeInstanceOf(PermanentMediaError);
    const thumbMsg = (thumbError as Error).message;
    expect(thumbMsg).not.toContain('X-Amz-Signature');
    expect(thumbMsg).not.toContain('X-Amz-Credential');
    expect(thumbMsg).not.toContain('X-Amz-Date');
  }, 15000);

  it('maps a missing MinIO object (HTTP 404) over presigned URL to PermanentMediaError without leaking credentials', async () => {
    const missingKey = `ffmpeg-int-${randomUUID()}/does-not-exist.mp4`;
    const { url: presignedUrl } =
      await storageService.getInternalPresignedGetUrl({
        bucket: storageCfg.videosBucket,
        key: missingKey,
      });

    let probeError: unknown;
    try {
      await ffmpegService.probeVideo(presignedUrl);
    } catch (err) {
      probeError = err;
    }

    expect(probeError).toBeInstanceOf(PermanentMediaError);
    const msg = (probeError as Error).message;
    expect(msg).toBe('Source video object not found in storage');
    expect(msg).not.toContain('X-Amz-Signature');
  }, 15000);
});
