import { RangeNotSatisfiableException } from './exceptions/video.exceptions';

export interface ParsedByteRange {
  start: number;
  end: number;
  chunkLength: number;
  s3Range: string;
  contentRange: string;
}

const BYTES_UNIT_PREFIX = /^bytes=/i;
const SINGLE_BYTE_RANGE_PATTERN = /^(\d*)-(\d*)$/;

/**
 * Parses a single RFC 9110 HTTP Byte-Range header against `totalSize`.
 *
 * Supported forms:
 * - Closed range: `bytes=start-end` (clamps `end` to `totalSize - 1`)
 * - Open-ended range: `bytes=start-` (caps `end` to `min(start + maxOpenRangeChunkBytes - 1, totalSize - 1)`)
 * - Suffix range: `bytes=-suffix` (resolves the final `min(suffix, totalSize)` bytes)
 *
 * Rejects malformed, empty, multi-range, and out-of-bounds headers with
 * `RangeNotSatisfiableException` carrying `Content-Range: bytes * /<totalSize>`.
 */
export function parseByteRange(
  rangeHeader: string,
  totalSize: number,
  maxOpenRangeChunkBytes: number,
): ParsedByteRange {
  const safeTotalSize =
    Number.isSafeInteger(totalSize) && totalSize > 0 ? totalSize : 0;

  if (safeTotalSize <= 0) {
    throw new RangeNotSatisfiableException(safeTotalSize);
  }

  const trimmed = rangeHeader.trim();
  if (!BYTES_UNIT_PREFIX.test(trimmed)) {
    throw new RangeNotSatisfiableException(safeTotalSize);
  }

  const rangeSpec = trimmed.replace(BYTES_UNIT_PREFIX, '');
  if (rangeSpec.includes(',')) {
    throw new RangeNotSatisfiableException(safeTotalSize);
  }

  const match = SINGLE_BYTE_RANGE_PATTERN.exec(rangeSpec);
  if (!match) {
    throw new RangeNotSatisfiableException(safeTotalSize);
  }

  const [, startStr, endStr] = match;
  if (startStr === '' && endStr === '') {
    throw new RangeNotSatisfiableException(safeTotalSize);
  }

  let start: number;
  let end: number;

  if (startStr === '') {
    // Suffix byte-range: bytes=-<suffix>
    const suffix = Number(endStr);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) {
      throw new RangeNotSatisfiableException(safeTotalSize);
    }
    start = Math.max(safeTotalSize - suffix, 0);
    end = safeTotalSize - 1;
  } else if (endStr === '') {
    // Open-ended byte-range: bytes=<start>-
    start = Number(startStr);
    if (!Number.isSafeInteger(start) || start < 0 || start >= safeTotalSize) {
      throw new RangeNotSatisfiableException(safeTotalSize);
    }
    const effectiveChunkBytes =
      Number.isSafeInteger(maxOpenRangeChunkBytes) && maxOpenRangeChunkBytes > 0
        ? maxOpenRangeChunkBytes
        : safeTotalSize;
    end = Math.min(start + effectiveChunkBytes - 1, safeTotalSize - 1);
  } else {
    // Closed byte-range: bytes=<start>-<end>
    start = Number(startStr);
    const requestedEnd = Number(endStr);
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(requestedEnd) ||
      start < 0 ||
      start >= safeTotalSize ||
      requestedEnd < start
    ) {
      throw new RangeNotSatisfiableException(safeTotalSize);
    }
    end = Math.min(requestedEnd, safeTotalSize - 1);
  }

  const chunkLength = end - start + 1;

  return {
    start,
    end,
    chunkLength,
    s3Range: `bytes=${start}-${end}`,
    contentRange: `bytes ${start}-${end}/${safeTotalSize}`,
  };
}
