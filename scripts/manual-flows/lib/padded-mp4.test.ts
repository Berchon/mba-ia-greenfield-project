import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  DEFAULT_PROOF_PART_SIZE_BYTES,
  DEFAULT_PROOF_SIZE_BYTES,
  FREE_BOX_HEADER_SIZE,
  MIN_S3_MULTIPART_PART_SIZE_BYTES,
  assertFastStartMp4,
  buildExtendedFreeBoxHeader,
  createPaddedMp4Plan,
  generateFastStartBaseMp4,
  inspectTopLevelMp4Boxes,
  iteratePaddedMp4PartChunks,
  resolveAdaptivePartSizeBytes,
} from './padded-mp4.ts';

function makeSyntheticBox(type: string, payloadBytes: number): Buffer {
  const totalSize = 8 + payloadBytes;
  const buf = Buffer.alloc(totalSize);
  buf.writeUInt32BE(totalSize, 0);
  buf.write(type, 4, 'ascii');
  buf.fill(type.charCodeAt(0), 8);
  return buf;
}

function makeSyntheticFastStartMp4(): Buffer {
  return Buffer.concat([
    makeSyntheticBox('ftyp', 16),
    makeSyntheticBox('moov', 32),
    makeSyntheticBox('mdat', 48),
  ]);
}

describe('padded-mp4 ISO BMFF utilities', () => {
  it('builds a valid 64-bit extended-size free box header for 10 GiB payloads', () => {
    const remaining = BigInt(DEFAULT_PROOF_SIZE_BYTES) - 24_576n;
    const header = buildExtendedFreeBoxHeader(remaining);

    assert.equal(header.byteLength, FREE_BOX_HEADER_SIZE);
    assert.equal(header.readUInt32BE(0), 1);
    assert.equal(header.toString('ascii', 4, 8), 'free');
    assert.equal(header.readBigUInt64BE(8), remaining);
  });

  it('rejects invalid free box sizes smaller than 16 bytes', () => {
    assert.throws(() => buildExtendedFreeBoxHeader(15), RangeError);
    assert.throws(() => buildExtendedFreeBoxHeader(0), RangeError);
    assert.throws(() => buildExtendedFreeBoxHeader(-1), RangeError);
    assert.throws(() => buildExtendedFreeBoxHeader(15n), RangeError);
  });

  it('validates fast-start box ordering (moov before mdat) and rejects non-fast-start or open-ended MP4s', () => {
    const fastStart = makeSyntheticFastStartMp4();
    const boxes = assertFastStartMp4(fastStart);
    assert.deepEqual(
      boxes.map((b) => b.type),
      ['ftyp', 'moov', 'mdat'],
    );

    const slowStart = Buffer.concat([
      makeSyntheticBox('ftyp', 16),
      makeSyntheticBox('mdat', 48),
      makeSyntheticBox('moov', 32),
    ]);
    assert.throws(() => assertFastStartMp4(slowStart), /not fast-start/);

    const openEnded = Buffer.concat([
      makeSyntheticBox('ftyp', 16),
      makeSyntheticBox('moov', 32),
      Buffer.from([0x00, 0x00, 0x00, 0x00, 0x6d, 0x64, 0x61, 0x74, 0xaa]),
    ]);
    assert.throws(() => assertFastStartMp4(openEnded), /size=0/);
  });

  it('resolves adaptive part sizes for both 10 GiB default and small smoke overrides', () => {
    assert.equal(
      resolveAdaptivePartSizeBytes(DEFAULT_PROOF_SIZE_BYTES),
      DEFAULT_PROOF_PART_SIZE_BYTES,
    );
    assert.equal(
      resolveAdaptivePartSizeBytes(12 * 1024 * 1024),
      MIN_S3_MULTIPART_PART_SIZE_BYTES,
    );
    assert.equal(
      resolveAdaptivePartSizeBytes(100 * 1024 * 1024, 10 * 1024 * 1024),
      10 * 1024 * 1024,
    );
    assert.throws(
      () => resolveAdaptivePartSizeBytes(20 * 1024 * 1024, 1024 * 1024),
      RangeError,
    );
  });

  it('produces exact 10 GiB (10,737,418,240 bytes) part math and 64-bit free box metadata without allocating 10 GiB', () => {
    const baseMp4 = makeSyntheticFastStartMp4();
    const plan = createPaddedMp4Plan(baseMp4, DEFAULT_PROOF_SIZE_BYTES, {
      partSizeBytes: 64 * 1024 * 1024,
      zeroSliceBytes: 1024 * 1024,
    });

    assert.equal(plan.totalBytes, DEFAULT_PROOF_SIZE_BYTES);
    assert.equal(plan.partCount, 160);
    assert.equal(plan.freeBoxOffset, baseMp4.byteLength);
    assert.equal(plan.freeBoxTotalBytes, DEFAULT_PROOF_SIZE_BYTES - baseMp4.byteLength);
    assert.equal(plan.zeroBuffer.byteLength, 1024 * 1024);

    const sumOfParts = plan.parts.reduce((acc, p) => acc + p.length, 0);
    assert.equal(sumOfParts, DEFAULT_PROOF_SIZE_BYTES);

    const boxes = inspectTopLevelMp4Boxes(plan.prefixBuffer, {
      allowTruncatedFinalBox: true,
    });
    assert.equal(boxes.length, 4);
    assert.equal(boxes[3].type, 'free');
    assert.equal(boxes[3].isExtended64, true);
    assert.equal(boxes[3].offset, baseMp4.byteLength);
    assert.equal(boxes[3].size, DEFAULT_PROOF_SIZE_BYTES - baseMp4.byteLength);
  });

  it('streams exact byte totals across arbitrary sizes and reuses a single zero-filled Buffer with zero copies', () => {
    const baseMp4 = makeSyntheticFastStartMp4(); // 120 bytes
    const arbitrarySizes = [
      baseMp4.byteLength + FREE_BOX_HEADER_SIZE, // exact header boundary (0 trailing zero bytes)
      baseMp4.byteLength + FREE_BOX_HEADER_SIZE + 1,
      500,
      10_007,
    ];

    for (const targetSize of arbitrarySizes) {
      const plan = createPaddedMp4Plan(baseMp4, targetSize, {
        partSizeBytes: 73, // deliberately cuts across prefixBuffer and zeroBuffer boundaries
        zeroSliceBytes: 64,
        enforceS3MinPartSize: false,
      });

      const assembled: Buffer[] = [];
      let totalStreamed = 0;

      for (let partNumber = 1; partNumber <= plan.partCount; partNumber++) {
        let partStreamed = 0;
        for (const chunk of iteratePaddedMp4PartChunks(plan, partNumber)) {
          partStreamed += chunk.byteLength;
          totalStreamed += chunk.byteLength;

          const backedByPrefix = chunk.buffer === plan.prefixBuffer.buffer;
          const backedByZero = chunk.buffer === plan.zeroBuffer.buffer;
          assert.ok(
            backedByPrefix || backedByZero,
            'every yielded chunk must be a zero-copy view over prefixBuffer or zeroBuffer',
          );
          assembled.push(Buffer.from(chunk));
        }
        assert.equal(partStreamed, plan.parts[partNumber - 1].length);
      }

      assert.equal(totalStreamed, targetSize);

      const fullFile = Buffer.concat(assembled);
      assert.equal(fullFile.byteLength, targetSize);

      const boxes = inspectTopLevelMp4Boxes(fullFile);
      assert.deepEqual(
        boxes.map((b) => b.type),
        ['ftyp', 'moov', 'mdat', 'free'],
      );
      assert.equal(boxes[3].isExtended64, true);
      assert.equal(boxes[3].size, targetSize - baseMp4.byteLength);

      const trailingZeros = fullFile.subarray(plan.prefixBuffer.byteLength);
      assert.ok(
        trailingZeros.every((byte) => byte === 0),
        'all trailing free box payload bytes must be 0x00',
      );
    }
  });

  it('reuses the exact same zeroBuffer ArrayBuffer across parts 2..N for multi-megabyte plans', () => {
    const baseMp4 = makeSyntheticFastStartMp4();
    const targetBytes = 12 * 1024 * 1024 + 12345;
    const plan = createPaddedMp4Plan(baseMp4, targetBytes, {
      partSizeBytes: MIN_S3_MULTIPART_PART_SIZE_BYTES,
      zeroSliceBytes: 512 * 1024,
    });

    assert.equal(plan.partCount, 3);

    let streamedTotal = 0;
    for (let partNumber = 1; partNumber <= plan.partCount; partNumber++) {
      let partBytes = 0;
      for (const chunk of iteratePaddedMp4PartChunks(plan, partNumber)) {
        partBytes += chunk.byteLength;
        if (partNumber > 1) {
          assert.equal(
            chunk.buffer,
            plan.zeroBuffer.buffer,
            `part ${partNumber} must reuse plan.zeroBuffer backing ArrayBuffer`,
          );
        }
      }
      assert.equal(partBytes, plan.parts[partNumber - 1].length);
      streamedTotal += partBytes;
    }

    assert.equal(streamedTotal, targetBytes);
  });

  it('rejects out-of-range totalBytes and partNumber values', () => {
    const baseMp4 = makeSyntheticFastStartMp4();
    assert.throws(
      () => createPaddedMp4Plan(baseMp4, baseMp4.byteLength + FREE_BOX_HEADER_SIZE - 1),
      RangeError,
    );
    const plan = createPaddedMp4Plan(baseMp4, 1024, {
      partSizeBytes: 512,
      enforceS3MinPartSize: false,
    });
    assert.throws(() => [...iteratePaddedMp4PartChunks(plan, 0)], RangeError);
    assert.throws(() => [...iteratePaddedMp4PartChunks(plan, 3)], RangeError);
  });

  it('generates a real fast-start MP4 head with moov before mdat and valid padded 64-bit free box', () => {
    const baseMp4 = generateFastStartBaseMp4({
      durationSeconds: 1,
      width: 320,
      height: 180,
      fps: 10,
    });
    const baseBoxes = assertFastStartMp4(baseMp4);
    assert.ok(baseBoxes.some((b) => b.type === 'ftyp'));
    assert.ok(baseBoxes.some((b) => b.type === 'moov'));
    assert.ok(baseBoxes.some((b) => b.type === 'mdat'));

    const targetSize = baseMp4.byteLength + 1024;
    const plan = createPaddedMp4Plan(baseMp4, targetSize, {
      partSizeBytes: targetSize,
      zeroSliceBytes: 256,
      enforceS3MinPartSize: false,
    });
    const fullBuffer = Buffer.concat([...iteratePaddedMp4PartChunks(plan, 1)]);
    const paddedBoxes = inspectTopLevelMp4Boxes(fullBuffer);
    assert.equal(paddedBoxes[paddedBoxes.length - 1].type, 'free');
    assert.equal(paddedBoxes[paddedBoxes.length - 1].isExtended64, true);
    assert.equal(fullBuffer.byteLength, targetSize);
  });
});
