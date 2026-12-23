import { Transform } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';
import {
  ALLOWED_VIDEO_MIME_TYPES,
  type AllowedVideoMimeType,
  MAX_FILENAME_LENGTH,
  MAX_TITLE_LENGTH,
  MAX_VIDEO_FILE_SIZE_BYTES,
} from '../videos.constants';

export class InitiateUploadDto {
  /**
   * Original video filename (trimmed, non-empty).
   * @example 'demo.mp4'
   */
  @Transform(({ value }: { value: unknown }): unknown =>
    typeof value === 'string' ? value.trim() : value,
  )
  @IsString()
  @IsNotEmpty()
  @MaxLength(MAX_FILENAME_LENGTH)
  // eslint-disable-next-line no-control-regex
  @Matches(/^[^\u0000-\u001f\u007f]+$/u, {
    message: 'fileName must not contain control characters',
  })
  fileName: string;

  /**
   * Allowlisted video MIME type.
   * @example 'video/mp4'
   */
  @IsString()
  @IsIn(ALLOWED_VIDEO_MIME_TYPES)
  mimeType: AllowedVideoMimeType;

  /**
   * Total video file size in bytes (max 10 GiB).
   * @example 1048576
   */
  @IsInt()
  @Min(1)
  @Max(MAX_VIDEO_FILE_SIZE_BYTES)
  fileSize: number;

  /**
   * Optional video title (defaults to sanitized fileName stem when omitted).
   * @example 'Demo Video'
   */
  @IsOptional()
  @Transform(({ value }: { value: unknown }): unknown =>
    typeof value === 'string' ? value.trim() : value,
  )
  @IsString()
  @MinLength(1)
  @MaxLength(MAX_TITLE_LENGTH)
  title?: string;
}
