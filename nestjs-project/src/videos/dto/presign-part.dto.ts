import { IsInt, Max, Min } from 'class-validator';
import { MAX_MULTIPART_PARTS } from '../videos.constants';

export class PresignPartDto {
  /**
   * 1-based multipart chunk index.
   * @example 1
   */
  @IsInt()
  @Min(1)
  @Max(MAX_MULTIPART_PARTS)
  partNumber: number;
}
