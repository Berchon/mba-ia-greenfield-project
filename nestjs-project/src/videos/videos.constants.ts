export const ALLOWED_VIDEO_MIME_TYPES = [
  'video/mp4',
  'video/webm',
  'video/quicktime',
  'video/x-matroska',
] as const;

export type AllowedVideoMimeType = (typeof ALLOWED_VIDEO_MIME_TYPES)[number];

export const MIME_TYPE_DEFAULT_EXTENSION: Record<AllowedVideoMimeType, string> =
  {
    'video/mp4': 'mp4',
    'video/webm': 'webm',
    'video/quicktime': 'mov',
    'video/x-matroska': 'mkv',
  };

export const MAX_VIDEO_FILE_SIZE_BYTES = 10_737_418_240; // 10 GiB
export const MIN_S3_MULTIPART_PART_SIZE_BYTES = 5_242_880; // 5 MiB S3 non-final part minimum
export const MAX_MULTIPART_PARTS = 10_000;
export const SHORT_CODE_MAX_RETRIES = 5;
export const MAX_TITLE_LENGTH = 200;
export const MAX_FILENAME_LENGTH = 255;
export const DEFAULT_UNTITLED_VIDEO_TITLE = 'Untitled Video';
