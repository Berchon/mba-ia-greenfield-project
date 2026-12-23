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
  });

  describe('suffix ranges (bytes=-suffix)', () => {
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
      ['non-numeric range', 'bytes=abc-def'],
      ['extra hyphen', 'bytes=0-10-20'],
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

    it('throws RangeNotSatisfiableException with bytes */0 when totalSize is 0', () => {
      try {
        parseByteRange('bytes=0-10', 0, CHUNK_LIMIT);
        fail('Expected RangeNotSatisfiableException to be thrown');
      } catch (err) {
        expect(err).toBeInstanceOf(RangeNotSatisfiableException);
        expect((err as RangeNotSatisfiableException).headers).toEqual({
          'Content-Range': 'bytes */0',
        });
      }
    });
  });
});
