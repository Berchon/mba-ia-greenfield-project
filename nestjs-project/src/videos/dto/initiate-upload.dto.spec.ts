import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import {
  ALLOWED_VIDEO_MIME_TYPES,
  MAX_FILENAME_LENGTH,
  MAX_TITLE_LENGTH,
  MAX_VIDEO_FILE_SIZE_BYTES,
} from '../videos.constants';
import { InitiateUploadDto } from './initiate-upload.dto';

async function validateDto(payload: Record<string, unknown>) {
  const dto = plainToInstance(InitiateUploadDto, payload);
  const errors = await validate(dto);
  return { dto, errors };
}

const VALID_PAYLOAD = {
  fileName: 'demo.mp4',
  mimeType: 'video/mp4',
  fileSize: 1024,
};

describe('InitiateUploadDto', () => {
  it('should accept exact fileSize boundaries (1 byte and 10 GiB)', async () => {
    const minResult = await validateDto({ ...VALID_PAYLOAD, fileSize: 1 });
    expect(minResult.errors).toHaveLength(0);

    const maxResult = await validateDto({
      ...VALID_PAYLOAD,
      fileSize: MAX_VIDEO_FILE_SIZE_BYTES,
    });
    expect(maxResult.errors).toHaveLength(0);
    expect(MAX_VIDEO_FILE_SIZE_BYTES).toBe(10_737_418_240);
  });

  it.each([0, -1, 1.5, MAX_VIDEO_FILE_SIZE_BYTES + 1])(
    'should reject invalid fileSize=%s',
    async (fileSize) => {
      const { errors } = await validateDto({ ...VALID_PAYLOAD, fileSize });
      expect(errors.some((e) => e.property === 'fileSize')).toBe(true);
    },
  );

  it.each(ALLOWED_VIDEO_MIME_TYPES)(
    'should accept allowlisted mimeType %s',
    async (mimeType) => {
      const { errors } = await validateDto({ ...VALID_PAYLOAD, mimeType });
      expect(errors).toHaveLength(0);
    },
  );

  it.each(['video/avi', 'image/png', 'application/octet-stream', ''])(
    'should reject disallowed mimeType %j',
    async (mimeType) => {
      const { errors } = await validateDto({ ...VALID_PAYLOAD, mimeType });
      expect(errors.some((e) => e.property === 'mimeType')).toBe(true);
    },
  );

  it('should trim fileName and reject empty, oversized, or control-character filenames', async () => {
    const trimmed = await validateDto({
      ...VALID_PAYLOAD,
      fileName: '  demo.mp4  ',
    });
    expect(trimmed.errors).toHaveLength(0);
    expect(trimmed.dto.fileName).toBe('demo.mp4');

    for (const fileName of [
      '',
      '   ',
      'bad\nname.mp4',
      'bad\u0000name.mp4',
      `${'a'.repeat(MAX_FILENAME_LENGTH + 1)}.mp4`,
    ]) {
      const { errors } = await validateDto({ ...VALID_PAYLOAD, fileName });
      expect(errors.some((e) => e.property === 'fileName')).toBe(true);
    }
  });

  it('should treat title as optional, trim valid titles, and reject empty or oversized titles', async () => {
    const omitted = await validateDto(VALID_PAYLOAD);
    expect(omitted.errors).toHaveLength(0);

    const valid = await validateDto({
      ...VALID_PAYLOAD,
      title: '  My Video  ',
    });
    expect(valid.errors).toHaveLength(0);
    expect(valid.dto.title).toBe('My Video');

    for (const title of ['', '   ', 't'.repeat(MAX_TITLE_LENGTH + 1)]) {
      const { errors } = await validateDto({ ...VALID_PAYLOAD, title });
      expect(errors.some((e) => e.property === 'title')).toBe(true);
    }
  });
});
