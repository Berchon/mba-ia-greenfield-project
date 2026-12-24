import { RangeNotSatisfiableException } from './exceptions/video.exceptions';
import { parseByteRange } from './range-parser.util';

describe('parseByteRange', () => {
  const TOTAL_SIZE = 4096;
  const CHUNK_LIMIT = 2048;

  describe('closed ranges (bytes=start-end)', () => {
    it('parses an exact closed byte range within bounds', () => {
      expect(parseByteRange('bytes=0-1023', TOTAL_SIZE, CHUNK_LIMIT)).toEqual({
        start: 0,
        end: 1023,
        chunkLength: 1024,
        s3Range: 'bytes=0-1023',
        contentRange: 'bytes 0-1023/4096',
      });
    });

    it('parses a single-byte closed range', () => {
      expect(parseByteRange('bytes=0-0', TOTAL_SIZE, CHUNK_LIMIT)).toEqual({
        start: 0,
        end: 0,
        chunkLength: 1,
        s3Range: 'bytes=0-0',
        contentRange: 'bytes 0-0/4096',
      });
    });

    it('clamps end to totalSize - 1 when requested end exceeds file size', () => {
      expect(
        parseByteRange('bytes=3000-99999', TOTAL_SIZE, CHUNK_LIMIT),
      ).toEqual({
        start: 3000,
        end: 4095,
        chunkLength: 1096,
        s3Range: 'bytes=3000-4095',
        contentRange: 'bytes 3000-4095/4096',
      });
    });

    it('parses the exact last single byte and the exact full-file closed range', () => {
      expect(
        parseByteRange('bytes=4095-4095', TOTAL_SIZE, CHUNK_LIMIT),
      ).toEqual({
        start: 4095,
        end: 4095,
        chunkLength: 1,
        s3Range: 'bytes=4095-4095',
        contentRange: 'bytes 4095-4095/4096',
      });

      expect(parseByteRange('bytes=0-4095', TOTAL_SIZE, CHUNK_LIMIT)).toEqual({
        start: 0,
        end: 4095,
        chunkLength: 4096,
        s3Range: 'bytes=0-4095',
        contentRange: 'bytes 0-4095/4096',
      });
    });

    it('accepts case-insensitive bytes unit and surrounding whitespace', () => {
      expect(
        parseByteRange('  BYTES=100-199  ', TOTAL_SIZE, CHUNK_LIMIT),
      ).toEqual({
        start: 100,
        end: 199,
        chunkLength: 100,
        s3Range: 'bytes=100-199',
        contentRange: 'bytes 100-199/4096',
      });
    });
  });

  describe('open-ended ranges (bytes=start-)', () => {
    it('caps open-ended range at maxOpenRangeChunkBytes', () => {
      expect(parseByteRange('bytes=0-', TOTAL_SIZE, CHUNK_LIMIT)).toEqual({
        start: 0,
        end: 2047,
        chunkLength: 2048,
        s3Range: 'bytes=0-2047',
        contentRange: 'bytes 0-2047/4096',
      });
    });

    it('clamps open-ended range to totalSize - 1 when remaining bytes are smaller than chunk limit', () => {
      expect(parseByteRange('bytes=3000-', TOTAL_SIZE, CHUNK_LIMIT)).toEqual({
        start: 3000,
        end: 4095,
        chunkLength: 1096,
        s3Range: 'bytes=3000-4095',
        contentRange: 'bytes 3000-4095/4096',
      });
    });

    it('resolves the last single byte when start equals totalSize - 1', () => {
      expect(parseByteRange('bytes=4095-', TOTAL_SIZE, CHUNK_LIMIT)).toEqual({
        start: 4095,
        end: 4095,
        chunkLength: 1,
        s3Range: 'bytes=4095-4095',
        contentRange: 'bytes 4095-4095/4096',
      });
    });

    it('falls back to full remaining size when maxOpenRangeChunkBytes is non-positive or NaN', () => {
      expect(parseByteRange('bytes=1024-', TOTAL_SIZE, 0)).toEqual({
        start: 1024,
        end: 4095,
        chunkLength: 3072,
        s3Range: 'bytes=1024-4095',
        contentRange: 'bytes 1024-4095/4096',
      });

      expect(parseByteRange('bytes=1024-', TOTAL_SIZE, Number.NaN)).toEqual({
        start: 1024,
        end: 4095,
        chunkLength: 3072,
        s3Range: 'bytes=1024-4095',
        contentRange: 'bytes 1024-4095/4096',
      });
    });
  });

  describe('suffix ranges (bytes=-suffix)', () => {
    it('resolves a 1-byte suffix and an exact totalSize suffix', () => {
      expect(parseByteRange('bytes=-1', TOTAL_SIZE, CHUNK_LIMIT)).toEqual({
        start: 4095,
        end: 4095,
        chunkLength: 1,
        s3Range: 'bytes=4095-4095',
        contentRange: 'bytes 4095-4095/4096',
      });

      expect(parseByteRange('bytes=-4096', TOTAL_SIZE, CHUNK_LIMIT)).toEqual({
        start: 0,
        end: 4095,
        chunkLength: 4096,
        s3Range: 'bytes=0-4095',
        contentRange: 'bytes 0-4095/4096',
      });
    });

    it('resolves the final suffix bytes', () => {
      expect(parseByteRange('bytes=-512', TOTAL_SIZE, CHUNK_LIMIT)).toEqual({
        start: 3584,
        end: 4095,
        chunkLength: 512,
        s3Range: 'bytes=3584-4095',
        contentRange: 'bytes 3584-4095/4096',
      });
    });

    it('clamps suffix larger than totalSize to the entire file', () => {
      expect(parseByteRange('bytes=-10000', TOTAL_SIZE, CHUNK_LIMIT)).toEqual({
        start: 0,
        end: 4095,
        chunkLength: 4096,
        s3Range: 'bytes=0-4095',
        contentRange: 'bytes 0-4095/4096',
      });
    });
  });

  describe('10 GiB (64-bit safe integer) boundary ranges', () => {
    const TEN_GIB = 10_737_418_240;
    const TWO_MIB = 2 * 1024 * 1024;

    it('handles closed, open-ended, and suffix ranges above 4 GiB accurately', () => {
      expect(
        parseByteRange('bytes=10737418000-10737418239', TEN_GIB, TWO_MIB),
      ).toEqual({
        start: 10_737_418_000,
        end: 10_737_418_239,
        chunkLength: 240,
        s3Range: 'bytes=10737418000-10737418239',
        contentRange: 'bytes 10737418000-10737418239/10737418240',
      });

      expect(parseByteRange('bytes=5368709120-', TEN_GIB, TWO_MIB)).toEqual({
        start: 5_368_709_120,
        end: 5_368_709_120 + TWO_MIB - 1,
        chunkLength: TWO_MIB,
        s3Range: `bytes=5368709120-${5_368_709_120 + TWO_MIB - 1}`,
        contentRange: `bytes 5368709120-${5_368_709_120 + TWO_MIB - 1}/10737418240`,
      });

      expect(parseByteRange('bytes=-1048576', TEN_GIB, TWO_MIB)).toEqual({
        start: TEN_GIB - 1_048_576,
        end: TEN_GIB - 1,
        chunkLength: 1_048_576,
        s3Range: `bytes=${TEN_GIB - 1_048_576}-${TEN_GIB - 1}`,
        contentRange: `bytes ${TEN_GIB - 1_048_576}-${TEN_GIB - 1}/10737418240`,
      });
    });

    it('throws 416 with exact 10 GiB totalSize when start equals 10 GiB', () => {
      try {
        parseByteRange('bytes=10737418240-', TEN_GIB, TWO_MIB);
        fail('Expected RangeNotSatisfiableException to be thrown');
      } catch (err) {
        expect(err).toBeInstanceOf(RangeNotSatisfiableException);
        expect((err as RangeNotSatisfiableException).headers).toEqual({
          'Content-Range': 'bytes */10737418240',
        });
      }
    });
  });

  describe('unsatisfiable and malformed ranges (416)', () => {
    const invalidCases: Array<[string, string]> = [
      ['out-of-bounds start (equals totalSize)', 'bytes=4096-5000'],
      ['out-of-bounds start (exceeds totalSize)', 'bytes=5000-6000'],
      ['out-of-bounds open-ended start', 'bytes=4096-'],
      ['inverted range (end < start)', 'bytes=500-100'],
      ['zero suffix range', 'bytes=-0'],
      ['empty bounds (bytes=-)', 'bytes=-'],
      ['unsupported unit', 'items=0-10'],
      ['multi-range request', 'bytes=0-10, 20-30'],
      ['multi-range with suffix', 'bytes=0-10, -5'],
      ['spaces around hyphen', 'bytes=0 - 10'],
      ['negative start with end', 'bytes=-10-20'],
      ['non-numeric range', 'bytes=abc-def'],
      ['extra hyphen', 'bytes=0-10-20'],
      [
        'unsafe integer closed range',
        'bytes=99999999999999999999-99999999999999999999',
      ],
      ['unsafe integer suffix range', 'bytes=-99999999999999999999'],
      ['empty header value', ''],
      ['whitespace only', '   '],
    ];

    it.each(invalidCases)(
      'throws RangeNotSatisfiableException with Content-Range header for %s',
      (_label, header) => {
        try {
          parseByteRange(header, TOTAL_SIZE, CHUNK_LIMIT);
          fail('Expected RangeNotSatisfiableException to be thrown');
        } catch (err) {
          expect(err).toBeInstanceOf(RangeNotSatisfiableException);
          const rangeErr = err as RangeNotSatisfiableException;
          expect(rangeErr.httpStatus).toBe(416);
          expect(rangeErr.errorCode).toBe('RANGE_NOT_SATISFIABLE');
          expect(rangeErr.headers).toEqual({
            'Content-Range': `bytes */${TOTAL_SIZE}`,
          });
        }
      },
    );

    it.each([0, -1, Number.NaN, Number.MAX_SAFE_INTEGER + 1])(
      'throws RangeNotSatisfiableException with bytes */0 when totalSize is invalid (%s)',
      (invalidTotalSize) => {
        try {
          parseByteRange('bytes=0-10', invalidTotalSize, CHUNK_LIMIT);
          fail('Expected RangeNotSatisfiableException to be thrown');
        } catch (err) {
          expect(err).toBeInstanceOf(RangeNotSatisfiableException);
          expect((err as RangeNotSatisfiableException).headers).toEqual({
            'Content-Range': 'bytes */0',
          });
        }
      },
    );
  });
});
