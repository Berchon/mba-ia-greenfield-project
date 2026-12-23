import { DataSource, QueryFailedError, Repository } from 'typeorm';
import { RefreshToken } from '../../auth/entities/refresh-token.entity';
import { VerificationToken } from '../../auth/entities/verification-token.entity';
import { Channel } from '../../channels/entities/channel.entity';
import {
  cleanAllTables,
  createTestDataSource,
} from '../../test/create-test-data-source';
import { User } from '../../users/entities/user.entity';
import { generateShortCode } from '../short-code.util';
import { VideoStatus } from '../video-status.enum';
import { Video } from './video.entity';

const ALL_ENTITIES = [User, Channel, Video, RefreshToken, VerificationToken];
const TEN_GB_BYTES = 10_737_418_240;

function pgErrorCode(err: unknown): string | undefined {
  if (!(err instanceof QueryFailedError)) return undefined;
  return (err as QueryFailedError & { code?: string }).code;
}

describe('Video entity (integration)', () => {
  let dataSource: DataSource;
  let userRepository: Repository<User>;
  let channelRepository: Repository<Channel>;
  let videoRepository: Repository<Video>;

  beforeAll(async () => {
    dataSource = createTestDataSource(ALL_ENTITIES);
    await dataSource.initialize();
    userRepository = dataSource.getRepository(User);
    channelRepository = dataSource.getRepository(Channel);
    videoRepository = dataSource.getRepository(Video);
  });

  afterAll(async () => {
    await dataSource.destroy();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
  });

  let counter = 0;
  async function createChannel(): Promise<Channel> {
    const seq = ++counter;
    const user = await userRepository.save(
      userRepository.create({
        email: `video_owner_${seq}@example.com`,
        password: 'hashed',
      }),
    );
    return channelRepository.save(
      channelRepository.create({
        name: `Channel ${seq}`,
        nickname: `vid_chan_${seq}`,
        user_id: user.id,
      }),
    );
  }

  function makeVideoInput(
    channelId: string,
    overrides: Partial<Video> = {},
  ): Partial<Video> {
    const seq = ++counter;
    return {
      channel_id: channelId,
      short_code: generateShortCode(),
      title: `Test Video ${seq}`,
      original_filename: `video-${seq}.mp4`,
      mime_type: 'video/mp4',
      file_size: 1024,
      storage_key: `${channelId}/vid-${seq}/original.mp4`,
      ...overrides,
    };
  }

  it('applies DRAFT default, null optional fields, timestamps, and 10GB bigint round-trip', async () => {
    const channel = await createChannel();
    const saved = await videoRepository.save(
      videoRepository.create(
        makeVideoInput(channel.id, { file_size: TEN_GB_BYTES }),
      ),
    );

    const found = await videoRepository.findOneByOrFail({ id: saved.id });

    expect(found.id).toBeDefined();
    expect(found.status).toBe(VideoStatus.DRAFT);
    expect(found.file_size).toBe(TEN_GB_BYTES);
    expect(typeof found.file_size).toBe('number');
    expect(found.thumbnail_key).toBeNull();
    expect(found.upload_id).toBeNull();
    expect(found.duration_seconds).toBeNull();
    expect(found.width).toBeNull();
    expect(found.height).toBeNull();
    expect(found.processing_error).toBeNull();
    expect(found.created_at).toBeInstanceOf(Date);
    expect(found.updated_at).toBeInstanceOf(Date);
  });

  it('enforces unique constraint on short_code (23505)', async () => {
    const channel = await createChannel();
    const sharedCode = generateShortCode();

    await videoRepository.save(
      videoRepository.create(
        makeVideoInput(channel.id, { short_code: sharedCode }),
      ),
    );

    let caught: unknown;
    try {
      await videoRepository.save(
        videoRepository.create(
          makeVideoInput(channel.id, { short_code: sharedCode }),
        ),
      );
    } catch (err) {
      caught = err;
    }

    expect(pgErrorCode(caught)).toBe('23505');
  });

  it('enforces unique constraint on storage_key (23505)', async () => {
    const channel = await createChannel();
    const sharedKey = `${channel.id}/duplicate/original.mp4`;

    await videoRepository.save(
      videoRepository.create(
        makeVideoInput(channel.id, { storage_key: sharedKey }),
      ),
    );

    let caught: unknown;
    try {
      await videoRepository.save(
        videoRepository.create(
          makeVideoInput(channel.id, { storage_key: sharedKey }),
        ),
      );
    } catch (err) {
      caught = err;
    }

    expect(pgErrorCode(caught)).toBe('23505');
  });

  it('cascades deletes from channels to videos', async () => {
    const channel = await createChannel();
    const video = await videoRepository.save(
      videoRepository.create(makeVideoInput(channel.id)),
    );

    await channelRepository.delete({ id: channel.id });

    const remaining = await videoRepository.findOneBy({ id: video.id });
    expect(remaining).toBeNull();
  });

  it('rejects invalid status enum values in PostgreSQL', async () => {
    const channel = await createChannel();
    const input = makeVideoInput(channel.id);

    await expect(
      dataSource.query(
        `INSERT INTO "videos" ("channel_id", "short_code", "title", "original_filename", "mime_type", "file_size", "status", "storage_key")
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          input.channel_id,
          input.short_code,
          input.title,
          input.original_filename,
          input.mime_type,
          input.file_size,
          'INVALID_STATUS',
          input.storage_key,
        ],
      ),
    ).rejects.toThrow();
  });
});
