import { registerAs } from '@nestjs/config';

export default registerAs('storage', () => {
  const internalEndpoint =
    process.env.STORAGE_INTERNAL_ENDPOINT || 'http://minio:9000';

  return {
    internalEndpoint,
    publicEndpoint: process.env.STORAGE_PUBLIC_ENDPOINT || internalEndpoint,
    accessKey: process.env.STORAGE_ACCESS_KEY!,
    secretKey: process.env.STORAGE_SECRET_KEY!,
    region: process.env.STORAGE_REGION || 'us-east-1',
    videosBucket: process.env.STORAGE_VIDEOS_BUCKET || 'videos',
    thumbnailsBucket: process.env.STORAGE_THUMBNAILS_BUCKET || 'thumbnails',
    presignTtlSeconds: parseInt(
      process.env.STORAGE_PRESIGN_TTL_SECONDS || '900',
      10,
    ),
    partSizeBytes: parseInt(
      process.env.STORAGE_PART_SIZE_BYTES || '10485760',
      10,
    ),
    streamChunkBytes: parseInt(process.env.STREAM_CHUNK_BYTES || '2097152', 10),
  };
});
