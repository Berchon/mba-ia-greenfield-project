import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_PROOF_SIZE_BYTES = 10_737_418_240; // 10 GiB
export const MIN_S3_MULTIPART_PART_SIZE_BYTES = 5 * 1024 * 1024; // 5 MiB
export const DEFAULT_PROOF_PART_SIZE_BYTES = 64 * 1024 * 1024; // 64 MiB
export const DEFAULT_ZERO_SLICE_BYTES = 4 * 1024 * 1024; // 4 MiB reusable zero buffer
export const MAX_S3_MULTIPART_PARTS = 10_000;
export const FREE_BOX_HEADER_SIZE = 16; // 4B size=1 + 4B 'free' + 8B largesize

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../..',
);

export interface Mp4BoxInfo {
  type: string;
  offset: number;
  size: number;
  headerSize: number;
  isExtended64: boolean;
}

export interface InspectMp4Options {
  /**
   * When true, allows the final box's declared size to extend past `buffer.byteLength`
   * (useful when inspecting a prefix buffer containing a trailing 64-bit `free` box header).
   */
  allowTruncatedFinalBox?: boolean;
}

export interface PaddedMp4PartSpec {
  partNumber: number;
  offset: number;
  length: number;
}

export interface PaddedMp4Plan {
  totalBytes: number;
  baseMp4Length: number;
  freeBoxOffset: number;
  freeBoxTotalBytes: number;
  partSizeBytes: number;
  partCount: number;
  parts: PaddedMp4PartSpec[];
  prefixBuffer: Buffer;
  zeroBuffer: Buffer;
}

export interface CreatePaddedMp4PlanOptions {
  partSizeBytes?: number;
  zeroSliceBytes?: number;
  /**
   * Enforces S3's 5 MiB minimum non-final part size when `partCount > 1`.
   * Defaults to `true`.
   */
  enforceS3MinPartSize?: boolean;
}

export interface GenerateFastStartMp4Options {
  durationSeconds?: number;
  width?: number;
  height?: number;
  fps?: number;
}

function assertSafePositiveInt(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${label} must be a positive safe integer, got ${value}`);
  }
}

/**
 * Parses top-level ISO BMFF boxes from a Buffer, supporting both 32-bit standard
 * sizes and 64-bit extended sizes (`size === 1` + 8-byte `largesize`).
 */
export function inspectTopLevelMp4Boxes(
  buffer: Buffer,
  options: InspectMp4Options = {},
): Mp4BoxInfo[] {
  const allowTruncatedFinalBox = options.allowTruncatedFinalBox ?? false;
  const boxes: Mp4BoxInfo[] = [];
  let offset = 0;

  while (offset < buffer.byteLength) {
    if (offset + 8 > buffer.byteLength) {
      throw new Error(
        `Truncated MP4 box header at offset ${offset} (remaining=${buffer.byteLength - offset} bytes)`,
      );
    }

    const size32 = buffer.readUInt32BE(offset);
    const type = buffer.toString('ascii', offset + 4, offset + 8);

    if (size32 === 0) {
      throw new Error(
        `Open-ended MP4 box "${type}" (size=0) at offset ${offset} cannot be safely padded`,
      );
    }

    let size: number;
    let headerSize: number;
    let isExtended64 = false;

    if (size32 === 1) {
      if (offset + FREE_BOX_HEADER_SIZE > buffer.byteLength) {
        throw new Error(
          `Truncated 64-bit extended MP4 box "${type}" header at offset ${offset}`,
        );
      }
      const largeSize = buffer.readBigUInt64BE(offset + 8);
      if (largeSize < BigInt(FREE_BOX_HEADER_SIZE)) {
        throw new Error(
          `Invalid 64-bit MP4 box "${type}" largesize=${largeSize} at offset ${offset}`,
        );
      }
      if (largeSize > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new Error(
          `MP4 box "${type}" largesize=${largeSize} exceeds Number.MAX_SAFE_INTEGER`,
        );
      }
      size = Number(largeSize);
      headerSize = FREE_BOX_HEADER_SIZE;
      isExtended64 = true;
    } else {
      if (size32 < 8) {
        throw new Error(
          `Invalid 32-bit MP4 box "${type}" size=${size32} at offset ${offset}`,
        );
      }
      size = size32;
      headerSize = 8;
    }

    const end = offset + size;
    if (end > buffer.byteLength) {
      if (allowTruncatedFinalBox) {
        boxes.push({ type, offset, size, headerSize, isExtended64 });
        break;
      }
      throw new Error(
        `MP4 box "${type}" at offset ${offset} declares size ${size}, exceeding buffer length ${buffer.byteLength}`,
      );
    }

    boxes.push({ type, offset, size, headerSize, isExtended64 });
    offset = end;
  }

  return boxes;
}

/**
 * Verifies that `buffer` is a valid fast-start ISO BMFF MP4 with `ftyp`, `moov`,
 * and `mdat` top-level boxes where `moov` precedes `mdat` and every box has an
 * explicit bounded size.
 */
export function assertFastStartMp4(buffer: Buffer): Mp4BoxInfo[] {
  const boxes = inspectTopLevelMp4Boxes(buffer);
  const ftyp = boxes.find((b) => b.type === 'ftyp');
  const moov = boxes.find((b) => b.type === 'moov');
  const mdat = boxes.find((b) => b.type === 'mdat');

  if (!ftyp) {
    throw new Error('Base MP4 is missing required top-level "ftyp" box');
  }
  if (!moov) {
    throw new Error('Base MP4 is missing required top-level "moov" box');
  }
  if (!mdat) {
    throw new Error('Base MP4 is missing required top-level "mdat" box');
  }
  if (moov.offset >= mdat.offset) {
    throw new Error(
      `Base MP4 is not fast-start: moov (${moov.offset}) must appear before mdat (${mdat.offset})`,
    );
  }

  return boxes;
}

/**
 * Builds an ISO/IEC 14496-12 64-bit extended-size `free` box header:
 * - bytes 0..3:  uint32 BE `1` (signals 64-bit `largesize`)
 * - bytes 4..7:  ASCII `'free'`
 * - bytes 8..15: uint64 BE `freeBoxTotalBytes` (includes this 16-byte header)
 */
export function buildExtendedFreeBoxHeader(
  freeBoxTotalBytes: number | bigint,
): Buffer {
  const sizeBigInt =
    typeof freeBoxTotalBytes === 'bigint'
      ? freeBoxTotalBytes
      : (() => {
          assertSafePositiveInt(freeBoxTotalBytes, 'freeBoxTotalBytes');
          return BigInt(freeBoxTotalBytes);
        })();

  if (sizeBigInt < BigInt(FREE_BOX_HEADER_SIZE)) {
    throw new RangeError(
      `freeBoxTotalBytes must be at least ${FREE_BOX_HEADER_SIZE}, got ${sizeBigInt}`,
    );
  }
  if (sizeBigInt > 0xffff_ffff_ffff_ffffn) {
    throw new RangeError(
      `freeBoxTotalBytes exceeds uint64 max: ${sizeBigInt}`,
    );
  }

  const header = Buffer.alloc(FREE_BOX_HEADER_SIZE);
  header.writeUInt32BE(1, 0);
  header.write('free', 4, 'ascii');
  header.writeBigUInt64BE(sizeBigInt, 8);
  return header;
}

/**
 * Resolves the multipart part size for a given logical target size.
 * - If `explicitPartSizeBytes` is supplied, validates S3 multipart constraints.
 * - Otherwise uses 64 MiB for large uploads and adapts down to 5 MiB for smaller
 *   smoke overrides (`5 MiB < totalBytes <= 64 MiB`) so multi-part resume is still exercised.
 */
export function resolveAdaptivePartSizeBytes(
  totalBytes: number,
  explicitPartSizeBytes?: number,
): number {
  assertSafePositiveInt(totalBytes, 'totalBytes');

  const partSizeBytes =
    explicitPartSizeBytes !== undefined
      ? explicitPartSizeBytes
      : totalBytes <= DEFAULT_PROOF_PART_SIZE_BYTES &&
          totalBytes > MIN_S3_MULTIPART_PART_SIZE_BYTES
        ? MIN_S3_MULTIPART_PART_SIZE_BYTES
        : DEFAULT_PROOF_PART_SIZE_BYTES;

  assertSafePositiveInt(partSizeBytes, 'partSizeBytes');

  const partCount = Math.ceil(totalBytes / partSizeBytes);
  if (partCount > 1 && partSizeBytes < MIN_S3_MULTIPART_PART_SIZE_BYTES) {
    throw new RangeError(
      `partSizeBytes (${partSizeBytes}) must be >= ${MIN_S3_MULTIPART_PART_SIZE_BYTES} (5 MiB) for multi-part S3 uploads`,
    );
  }
  if (partCount > MAX_S3_MULTIPART_PARTS) {
    throw new RangeError(
      `Computed partCount (${partCount}) exceeds S3 limit (${MAX_S3_MULTIPART_PARTS})`,
    );
  }

  return partSizeBytes;
}

/**
 * Constructs a zero-disk, O(1)-memory streaming plan for a padded fast-start MP4
 * whose exact logical byte length equals `totalBytes` (default 10 GiB).
 */
export function createPaddedMp4Plan(
  baseMp4: Buffer,
  totalBytes = DEFAULT_PROOF_SIZE_BYTES,
  options: CreatePaddedMp4PlanOptions = {},
): PaddedMp4Plan {
  assertSafePositiveInt(totalBytes, 'totalBytes');

  const minTotalBytes = baseMp4.byteLength + FREE_BOX_HEADER_SIZE;
  if (totalBytes < minTotalBytes) {
    throw new RangeError(
      `totalBytes (${totalBytes}) must be >= baseMp4.byteLength + ${FREE_BOX_HEADER_SIZE} (${minTotalBytes})`,
    );
  }

  const enforceS3MinPartSize = options.enforceS3MinPartSize ?? true;
  const partSizeBytes = enforceS3MinPartSize
    ? resolveAdaptivePartSizeBytes(totalBytes, options.partSizeBytes)
    : (options.partSizeBytes ?? DEFAULT_PROOF_PART_SIZE_BYTES);

  assertSafePositiveInt(partSizeBytes, 'partSizeBytes');

  const partCount = Math.ceil(totalBytes / partSizeBytes);
  if (partCount > MAX_S3_MULTIPART_PARTS) {
    throw new RangeError(
      `Computed partCount (${partCount}) exceeds S3 limit (${MAX_S3_MULTIPART_PARTS})`,
    );
  }

  const zeroSliceBytes = options.zeroSliceBytes ?? DEFAULT_ZERO_SLICE_BYTES;
  assertSafePositiveInt(zeroSliceBytes, 'zeroSliceBytes');

  const freeBoxOffset = baseMp4.byteLength;
  const freeBoxTotalBytes = totalBytes - freeBoxOffset;
  const freeBoxHeader = buildExtendedFreeBoxHeader(freeBoxTotalBytes);
  const prefixBuffer = Buffer.concat([baseMp4, freeBoxHeader]);

  const trailingZeroBytes = totalBytes - prefixBuffer.byteLength;
  const zeroBufferSize =
    trailingZeroBytes > 0 ? Math.min(zeroSliceBytes, trailingZeroBytes) : 1;
  const zeroBuffer = Buffer.alloc(zeroBufferSize);

  const parts: PaddedMp4PartSpec[] = [];
  for (let index = 0; index < partCount; index++) {
    const offset = index * partSizeBytes;
    const length = Math.min(partSizeBytes, totalBytes - offset);
    parts.push({
      partNumber: index + 1,
      offset,
      length,
    });
  }

  return {
    totalBytes,
    baseMp4Length: baseMp4.byteLength,
    freeBoxOffset,
    freeBoxTotalBytes,
    partSizeBytes,
    partCount,
    parts,
    prefixBuffer,
    zeroBuffer,
  };
}

/**
 * Yields zero-copy `Buffer` slices for a 1-based multipart part using only
 * `plan.prefixBuffer` and the single reusable `plan.zeroBuffer` (O(1) memory).
 */
export function* iteratePaddedMp4PartChunks(
  plan: PaddedMp4Plan,
  partNumber: number,
): Generator<Buffer> {
  if (
    !Number.isSafeInteger(partNumber) ||
    partNumber < 1 ||
    partNumber > plan.partCount
  ) {
    throw new RangeError(
      `partNumber must be between 1 and ${plan.partCount}, got ${partNumber}`,
    );
  }

  const part = plan.parts[partNumber - 1];
  let cursor = part.offset;
  const partEnd = part.offset + part.length;

  if (cursor < plan.prefixBuffer.byteLength) {
    const prefixEnd = Math.min(partEnd, plan.prefixBuffer.byteLength);
    yield plan.prefixBuffer.subarray(cursor, prefixEnd);
    cursor = prefixEnd;
  }

  while (cursor < partEnd) {
    const chunkLen = Math.min(partEnd - cursor, plan.zeroBuffer.byteLength);
    yield plan.zeroBuffer.subarray(0, chunkLen);
    cursor += chunkLen;
  }
}

/**
 * Generates a small valid fast-start H.264 MP4 (`moov` before `mdat`) in memory.
 * On Linux, writes the tiny intermediate mux output to RAM-backed `/dev/shm`
 * (0 bytes written to host disk) and removes it immediately in `finally`.
 * Falls back to `ffmpeg` inside the `nestjs-api` container if host `ffmpeg` or
 * `/dev/shm` is unavailable.
 */
export function generateFastStartBaseMp4(
  options: GenerateFastStartMp4Options = {},
): Buffer {
  const durationSeconds = options.durationSeconds ?? 2;
  const width = options.width ?? 320;
  const height = options.height ?? 180;
  const fps = options.fps ?? 15;

  assertSafePositiveInt(durationSeconds, 'durationSeconds');
  assertSafePositiveInt(width, 'width');
  assertSafePositiveInt(height, 'height');
  assertSafePositiveInt(fps, 'fps');

  const ffmpegArgs = [
    '-y',
    '-hide_banner',
    '-loglevel',
    'error',
    '-f',
    'lavfi',
    '-i',
    `testsrc2=duration=${durationSeconds}:size=${width}x${height}:rate=${fps}`,
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-pix_fmt',
    'yuv420p',
    '-movflags',
    '+faststart',
  ];

  const uniqueSuffix = `${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  let buffer: Buffer | null = null;

  if (fs.existsSync('/dev/shm')) {
    const shmPath = path.join(
      '/dev/shm',
      `streamtube-faststart-${uniqueSuffix}.mp4`,
    );
    try {
      execFileSync('ffmpeg', [...ffmpegArgs, shmPath], {
        maxBuffer: 10 * 1024 * 1024,
      });
      buffer = fs.readFileSync(shmPath);
    } catch {
      buffer = null;
    } finally {
      fs.rmSync(shmPath, { force: true });
    }
  }

  if (buffer === null) {
    const composeFile = path.join(REPO_ROOT, 'nestjs-project', 'compose.yaml');
    const containerOut = `/tmp/streamtube-faststart-${uniqueSuffix}.mp4`;
    let dockerCreatedFile = false;
    try {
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
          ...ffmpegArgs,
          containerOut,
        ],
        { maxBuffer: 10 * 1024 * 1024 },
      );
      dockerCreatedFile = true;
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
    } catch {
      const tmpPath = path.join(
        os.tmpdir(),
        `streamtube-faststart-${uniqueSuffix}.mp4`,
      );
      try {
        execFileSync('ffmpeg', [...ffmpegArgs, tmpPath], {
          maxBuffer: 10 * 1024 * 1024,
        });
        buffer = fs.readFileSync(tmpPath);
      } finally {
        fs.rmSync(tmpPath, { force: true });
      }
    } finally {
      if (dockerCreatedFile) {
        try {
          execFileSync(
            'docker',
            [
              'compose',
              '-f',
              composeFile,
              'exec',
              '-T',
              'nestjs-api',
              'rm',
              '-f',
              containerOut,
            ],
            { stdio: 'ignore' },
          );
        } catch {
          // Best-effort container temp cleanup.
        }
      }
    }
  }

  if (buffer.byteLength < 1024) {
    throw new Error(
      `Generated fast-start MP4 is unexpectedly small (${buffer.byteLength} bytes)`,
    );
  }

  assertFastStartMp4(buffer);
  return buffer;
}
