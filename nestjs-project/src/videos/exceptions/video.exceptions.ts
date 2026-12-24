import { DomainException } from '../../common/exceptions/domain.exception';

export class ChannelNotFoundException extends DomainException {
  constructor() {
    super('CHANNEL_NOT_FOUND', 404, 'Channel not found for authenticated user');
  }
}

export class VideoNotFoundException extends DomainException {
  constructor() {
    super('VIDEO_NOT_FOUND', 404, 'Video not found');
  }
}

export class ThumbnailNotFoundException extends DomainException {
  constructor() {
    super('THUMBNAIL_NOT_FOUND', 404, 'Video thumbnail not found');
  }
}

export class VideoAccessDeniedException extends DomainException {
  constructor() {
    super(
      'VIDEO_ACCESS_DENIED',
      403,
      'You do not have permission to access this video',
    );
  }
}

export class InvalidVideoStatusException extends DomainException {
  constructor(message = 'Video status does not allow this operation') {
    super('INVALID_VIDEO_STATUS', 409, message);
  }
}

export class VideoNotReadyException extends DomainException {
  constructor() {
    super('VIDEO_NOT_READY', 409, 'Video is not ready for playback');
  }
}

export class UploadCompletionFailedException extends DomainException {
  constructor(message = 'Failed to complete multipart upload') {
    super('UPLOAD_COMPLETION_FAILED', 400, message);
  }
}

export class InvalidUploadPartNumberException extends DomainException {
  constructor(message = 'Part number exceeds allowed range for this upload') {
    super('INVALID_PART_NUMBER', 400, message);
  }
}

export class RangeNotSatisfiableException extends DomainException {
  constructor(
    totalSize?: number,
    message = 'Requested byte range is not satisfiable',
  ) {
    const headers =
      totalSize !== undefined
        ? { 'Content-Range': `bytes */${totalSize}` }
        : undefined;
    super('RANGE_NOT_SATISFIABLE', 416, message, headers);
  }
}

export class ShortCodeGenerationFailedException extends DomainException {
  constructor() {
    super(
      'SHORT_CODE_GENERATION_FAILED',
      503,
      'Could not generate a unique short code for the video',
    );
  }
}
