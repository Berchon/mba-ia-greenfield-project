import { DomainException } from '../../common/exceptions/domain.exception';
import {
  ChannelNotFoundException,
  InvalidUploadPartNumberException,
  InvalidVideoStatusException,
  RangeNotSatisfiableException,
  ShortCodeGenerationFailedException,
  ThumbnailNotFoundException,
  UploadCompletionFailedException,
  VideoAccessDeniedException,
  VideoNotFoundException,
  VideoNotReadyException,
} from './video.exceptions';

describe('video.exceptions', () => {
  it.each([
    {
      name: 'ChannelNotFoundException',
      instance: new ChannelNotFoundException(),
      errorCode: 'CHANNEL_NOT_FOUND',
      httpStatus: 404,
      message: 'Channel not found for authenticated user',
    },
    {
      name: 'VideoNotFoundException',
      instance: new VideoNotFoundException(),
      errorCode: 'VIDEO_NOT_FOUND',
      httpStatus: 404,
      message: 'Video not found',
    },
    {
      name: 'ThumbnailNotFoundException',
      instance: new ThumbnailNotFoundException(),
      errorCode: 'THUMBNAIL_NOT_FOUND',
      httpStatus: 404,
      message: 'Video thumbnail not found',
    },
    {
      name: 'VideoAccessDeniedException',
      instance: new VideoAccessDeniedException(),
      errorCode: 'VIDEO_ACCESS_DENIED',
      httpStatus: 403,
      message: 'You do not have permission to access this video',
    },
    {
      name: 'InvalidVideoStatusException (default)',
      instance: new InvalidVideoStatusException(),
      errorCode: 'INVALID_VIDEO_STATUS',
      httpStatus: 409,
      message: 'Video status does not allow this operation',
    },
    {
      name: 'InvalidVideoStatusException (custom)',
      instance: new InvalidVideoStatusException('Cannot complete from READY'),
      errorCode: 'INVALID_VIDEO_STATUS',
      httpStatus: 409,
      message: 'Cannot complete from READY',
    },
    {
      name: 'VideoNotReadyException',
      instance: new VideoNotReadyException(),
      errorCode: 'VIDEO_NOT_READY',
      httpStatus: 409,
      message: 'Video is not ready for playback',
    },
    {
      name: 'UploadCompletionFailedException (default)',
      instance: new UploadCompletionFailedException(),
      errorCode: 'UPLOAD_COMPLETION_FAILED',
      httpStatus: 400,
      message: 'Failed to complete multipart upload',
    },
    {
      name: 'UploadCompletionFailedException (custom)',
      instance: new UploadCompletionFailedException('Invalid part ETag'),
      errorCode: 'UPLOAD_COMPLETION_FAILED',
      httpStatus: 400,
      message: 'Invalid part ETag',
    },
    {
      name: 'InvalidUploadPartNumberException (default)',
      instance: new InvalidUploadPartNumberException(),
      errorCode: 'INVALID_PART_NUMBER',
      httpStatus: 400,
      message: 'Part number exceeds allowed range for this upload',
    },
    {
      name: 'InvalidUploadPartNumberException (custom)',
      instance: new InvalidUploadPartNumberException(
        'Part number 2 exceeds max 1',
      ),
      errorCode: 'INVALID_PART_NUMBER',
      httpStatus: 400,
      message: 'Part number 2 exceeds max 1',
    },
    {
      name: 'ShortCodeGenerationFailedException',
      instance: new ShortCodeGenerationFailedException(),
      errorCode: 'SHORT_CODE_GENERATION_FAILED',
      httpStatus: 503,
      message: 'Could not generate a unique short code for the video',
    },
  ])(
    'should map $name to $httpStatus / $errorCode',
    ({ instance, errorCode, httpStatus, message }) => {
      expect(instance).toBeInstanceOf(Error);
      expect(instance).toBeInstanceOf(DomainException);
      expect(instance.errorCode).toBe(errorCode);
      expect(instance.httpStatus).toBe(httpStatus);
      expect(instance.message).toBe(message);
      expect(instance.headers).toBeUndefined();
    },
  );

  it('should map RangeNotSatisfiableException with optional Content-Range header', () => {
    const withoutSize = new RangeNotSatisfiableException();
    expect(withoutSize).toBeInstanceOf(DomainException);
    expect(withoutSize.errorCode).toBe('RANGE_NOT_SATISFIABLE');
    expect(withoutSize.httpStatus).toBe(416);
    expect(withoutSize.message).toBe('Requested byte range is not satisfiable');
    expect(withoutSize.headers).toBeUndefined();

    const withSize = new RangeNotSatisfiableException(1024, 'Past EOF');
    expect(withSize.errorCode).toBe('RANGE_NOT_SATISFIABLE');
    expect(withSize.httpStatus).toBe(416);
    expect(withSize.message).toBe('Past EOF');
    expect(withSize.headers).toEqual({ 'Content-Range': 'bytes */1024' });
  });
});
