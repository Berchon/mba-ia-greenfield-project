import { PassThrough, Writable } from 'node:stream';
import type { LoggerService } from '@nestjs/common';
import type { Response } from 'express';
import { pipeStreamToResponse } from './stream-response.util';

interface MockResponseHandle {
  res: Response;
  headers: Map<string, string>;
  writtenChunks: Buffer[];
  statusMock: jest.Mock;
  jsonMock: jest.Mock;
  typeMock: jest.Mock;
  destroySpy: jest.SpyInstance;
  setHeadersSent: (value: boolean) => void;
  setWritableEnded: (value: boolean) => void;
}

function createMockExpressResponse(
  initialHeaders: Record<string, string> = {},
): MockResponseHandle {
  const headers = new Map<string, string>();
  for (const [key, value] of Object.entries(initialHeaders)) {
    headers.set(key.toLowerCase(), value);
  }

  let headersSent = false;
  let writableEndedFlag = false;
  const writtenChunks: Buffer[] = [];

  const jsonMock = jest.fn();
  const statusMock = jest.fn().mockReturnValue({ json: jsonMock });
  const typeMock = jest.fn((contentType: string) => {
    headers.set('content-type', contentType);
    return writable;
  });

  const writable = new Writable({
    write(chunk: Buffer | string, _encoding, callback) {
      writtenChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      callback();
    },
  });

  Object.defineProperty(writable, 'headersSent', {
    get: () => headersSent,
    configurable: true,
  });
  Object.defineProperty(writable, 'writableEnded', {
    get: () => writableEndedFlag,
    configurable: true,
  });

  const destroySpy = jest.spyOn(writable, 'destroy');

  const res = Object.assign(writable, {
    setHeader: jest.fn((name: string, value: string) => {
      headers.set(name.toLowerCase(), value);
      return writable;
    }),
    removeHeader: jest.fn((name: string) => {
      headers.delete(name.toLowerCase());
    }),
    getHeader: jest.fn((name: string) => headers.get(name.toLowerCase())),
    type: typeMock,
    status: statusMock,
    json: jsonMock,
  }) as unknown as Response;

  return {
    res,
    headers,
    writtenChunks,
    statusMock,
    jsonMock,
    typeMock,
    destroySpy,
    setHeadersSent: (value: boolean) => {
      headersSent = value;
    },
    setWritableEnded: (value: boolean) => {
      writableEndedFlag = value;
    },
  };
}

describe('pipeStreamToResponse', () => {
  let logger: LoggerService;
  let errorMock: jest.Mock;

  beforeEach(() => {
    errorMock = jest.fn();
    logger = {
      log: jest.fn(),
      error: errorMock,
      warn: jest.fn(),
    };
  });

  it('pipes all upstream chunks cleanly to the response until EOF', async () => {
    const body = new PassThrough();
    const mockRes = createMockExpressResponse();

    const finished = new Promise<void>((resolve) => {
      mockRes.res.on('finish', () => resolve());
    });

    pipeStreamToResponse(body, mockRes.res, logger);

    body.write(Buffer.from('chunk-1-'));
    body.write(Buffer.from('chunk-2'));
    body.end();

    await finished;

    expect(Buffer.concat(mockRes.writtenChunks).toString('utf8')).toBe(
      'chunk-1-chunk-2',
    );
    expect(errorMock).not.toHaveBeenCalled();
  });

  it('destroys and unpipes upstream stream when response closes early', () => {
    const body = new PassThrough();
    const unpipeSpy = jest.spyOn(body, 'unpipe');
    const destroySpy = jest.spyOn(body, 'destroy');
    const mockRes = createMockExpressResponse();

    pipeStreamToResponse(body, mockRes.res, logger);

    mockRes.res.emit('close');

    expect(unpipeSpy).toHaveBeenCalledWith(mockRes.res);
    expect(destroySpy).toHaveBeenCalledTimes(1);
    expect(body.destroyed).toBe(true);
  });

  it('destroys upstream stream mid-transfer on premature client disconnect without writing a 500 JSON envelope', () => {
    const body = new PassThrough();
    const unpipeSpy = jest.spyOn(body, 'unpipe');
    const destroySpy = jest.spyOn(body, 'destroy');
    const mockRes = createMockExpressResponse({ 'Content-Type': 'video/mp4' });
    mockRes.setHeadersSent(true);

    pipeStreamToResponse(body, mockRes.res, logger);

    body.write(Buffer.from('partial-frame-bytes'));
    mockRes.res.emit('close');
    mockRes.res.emit('close');

    expect(unpipeSpy).toHaveBeenCalledWith(mockRes.res);
    expect(destroySpy).toHaveBeenCalledTimes(1);
    expect(body.destroyed).toBe(true);
    expect(mockRes.statusMock).not.toHaveBeenCalled();
    expect(mockRes.jsonMock).not.toHaveBeenCalled();
    expect(errorMock).not.toHaveBeenCalled();
  });

  it('clears pre-set media/cache headers and responds 500 JSON when stream errors before headers are sent', () => {
    const body = new PassThrough();
    const unpipeSpy = jest.spyOn(body, 'unpipe');
    const mockRes = createMockExpressResponse({
      'Content-Type': 'image/jpeg',
      'Content-Length': '2048',
      'Content-Range': 'bytes 0-1023/4096',
      'Accept-Ranges': 'bytes',
      'Content-Disposition': 'attachment; filename="demo.mp4"',
      'Cache-Control': 'public, max-age=86400',
    });

    pipeStreamToResponse(body, mockRes.res, logger);

    body.emit('error', new Error('S3 socket reset'));

    expect(unpipeSpy).toHaveBeenCalledWith(mockRes.res);
    expect(body.destroyed).toBe(true);
    expect(mockRes.headers.has('content-length')).toBe(false);
    expect(mockRes.headers.has('content-range')).toBe(false);
    expect(mockRes.headers.has('accept-ranges')).toBe(false);
    expect(mockRes.headers.has('content-disposition')).toBe(false);
    expect(mockRes.headers.has('cache-control')).toBe(false);
    expect(mockRes.typeMock).toHaveBeenCalledWith('application/json');
    expect(mockRes.headers.get('content-type')).toBe('application/json');
    expect(mockRes.statusMock).toHaveBeenCalledWith(500);
    expect(mockRes.jsonMock).toHaveBeenCalledWith({
      statusCode: 500,
      error: 'INTERNAL_SERVER_ERROR',
      message: 'Failed to stream media from storage',
    });
    expect(errorMock).toHaveBeenCalled();
  });

  it('destroys response when stream errors mid-transfer after headers were sent', () => {
    const body = new PassThrough();
    const mockRes = createMockExpressResponse({ 'Content-Type': 'video/mp4' });
    mockRes.setHeadersSent(true);
    mockRes.setWritableEnded(false);
    // Attach no-op error listener so Writable.destroy(err) does not throw uncaught error in test
    mockRes.res.on('error', () => undefined);

    pipeStreamToResponse(body, mockRes.res, logger);

    const streamErr = new Error('Truncated S3 chunk');
    body.emit('error', streamErr);

    expect(body.destroyed).toBe(true);
    expect(mockRes.statusMock).not.toHaveBeenCalled();
    expect(mockRes.jsonMock).not.toHaveBeenCalled();
    expect(mockRes.destroySpy).toHaveBeenCalledWith(streamErr);
  });

  it('does not write or destroy response if stream errors after response already ended', () => {
    const body = new PassThrough();
    const mockRes = createMockExpressResponse();
    mockRes.setHeadersSent(true);
    mockRes.setWritableEnded(true);

    pipeStreamToResponse(body, mockRes.res, logger);

    body.emit('error', new Error('Late upstream error'));

    expect(body.destroyed).toBe(true);
    expect(mockRes.statusMock).not.toHaveBeenCalled();
    expect(mockRes.jsonMock).not.toHaveBeenCalled();
    expect(mockRes.destroySpy).not.toHaveBeenCalled();
  });
});
