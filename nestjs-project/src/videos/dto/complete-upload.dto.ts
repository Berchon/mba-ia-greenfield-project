import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsInt,
  IsNotEmpty,
  IsString,
  Max,
  Min,
  ValidateNested,
} from 'class-validator';
import { MAX_MULTIPART_PARTS } from '../videos.constants';

export class UploadPartInputDto {
  /**
   * 1-based multipart chunk index.
   * @example 1
   */
  @IsInt()
  @Min(1)
  @Max(MAX_MULTIPART_PARTS)
  partNumber: number;

  /**
   * ETag returned by S3/MinIO when uploading this part.
   * @example '"d41d8cd98f00b204e9800998ecf8427e"'
   */
  @Transform(({ value }: { value: unknown }): unknown =>
    typeof value === 'string' ? value.trim() : value,
  )
  @IsString()
  @IsNotEmpty()
  etag: string;
}

export class CompleteUploadDto {
  /**
   * Uploaded multipart parts with distinct partNumber values.
   */
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_MULTIPART_PARTS)
  @ValidateNested({ each: true })
  @Type(() => UploadPartInputDto)
  @ArrayUnique(
    (part: unknown) =>
      part && typeof part === 'object'
        ? (part as UploadPartInputDto).partNumber
        : part,
    { message: 'parts must not contain duplicate partNumber entries' },
  )
  parts: UploadPartInputDto[];
}
