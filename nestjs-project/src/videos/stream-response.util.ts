import type { Readable } from 'node:stream';
import { HttpStatus, type LoggerService } from '@nestjs/common';
import type { Response } from 'express';

const MEDIA_RESPONSE_HEADERS = [
  'Content-Type',
  'Content-Length',
  'Content-Range',
  'Accept-Ranges',
  'Content-Disposition',
  'Cache-Control',
] as const;

/**
 * Pipes a storage `Readable` stream into an Express `Response`, ensuring:
 * - Client disconnect (`res` `'close'`) immediately destroys the upstream stream
 *   to prevent S3/MinIO socket exhaustion.
 * - Upstream stream errors before headers are flushed clear pre-set media/cache
 *   headers and emit a clean `500` `application/json` error envelope.
 * - Upstream stream errors after headers are flushed destroy the response so
 *   clients detect truncation cleanly instead of receiving silent corruption.
 */
export function pipeStreamToResponse(
  body: Readable,
  res: Response,
  logger: LoggerService,
): void {
  const destroyStream = (): void => {
    body.unpipe(res);
    if (!body.destroyed) {
      body.destroy();
    }
  };

  res.on('close', destroyStream);
  body.on('error', (err: Error) => {
    logger.error(
      `Error streaming object from storage: ${err.message}`,
      err.stack,
    );
    destroyStream();

    if (!res.headersSent) {
      for (const header of MEDIA_RESPONSE_HEADERS) {
        res.removeHeader(header);
      }
      res.type('application/json');
      res.status(HttpStatus.INTERNAL_SERVER_ERROR).json({
        statusCode: HttpStatus.INTERNAL_SERVER_ERROR,
        error: 'INTERNAL_SERVER_ERROR',
        message: 'Failed to stream media from storage',
      });
    } else if (!res.writableEnded) {
      res.destroy(err);
    }
  });

  body.pipe(res);
}
