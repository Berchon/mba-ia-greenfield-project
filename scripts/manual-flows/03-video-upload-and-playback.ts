import {
  createConfirmedUserAndLogin,
  getSampleMp4Buffer,
  type ConfirmedUserSession,
} from './lib/fixtures.ts';
import {
  apiRequest,
  ensureApiReachable,
  uploadToPresignedUrl,
} from './lib/http.ts';
import { ensureMailpitReachable } from './lib/mailpit.ts';
import {
  assertCondition,
  assertStatus,
  runFlowMain,
  sleep,
} from './lib/runner.ts';

interface InitUploadResponse {
  videoId: string;
  shortCode: string;
  status: string;
  uploadId: string;
  storageKey: string;
  partSizeBytes: number;
  maxParts: number;
}

interface PresignPartResponse {
  partNumber: number;
  url: string;
  expiresIn: number;
}

interface ListPartsResponse {
  videoId: string;
  uploadId: string;
  parts: Array<{ partNumber: number; etag: string; size: number }>;
}

interface CompleteResponse {
  id: string;
  shortCode: string;
  status: string;
}

interface VideoStatusResponse {
  id: string;
  shortCode: string;
  title: string;
  status: string;
  mimeType: string;
  fileSize: number;
  durationSeconds: number | null;
  width: number | null;
  height: number | null;
  thumbnailUrl: string | null;
  streamUrl: string | null;
  downloadUrl: string | null;
  processingError: string | null;
}

await runFlowMain(
  '03 — Video Upload, Real Worker Processing, Ownership Guards & Public Playback',
  async (runner) => {
    await ensureApiReachable();
    await ensureMailpitReachable();

    const sampleMp4 = getSampleMp4Buffer();
    let owner!: ConfirmedUserSession;
    let intruder!: ConfirmedUserSession;
    let videoId = '';
    let shortCode = '';
    let presignedUrl = '';
    let part1Etag = '';

    await runner.step('happy', 'Provision two confirmed users (owner + another user for 403 checks)', async () => {
      owner = await createConfirmedUserAndLogin('video-owner');
      intruder = await createConfirmedUserAndLogin('video-other');
    });

    await runner.step('happy', `POST /videos/uploads/init registers DRAFT video (${sampleMp4.byteLength} bytes) (201)`, async () => {
      const res = await apiRequest<InitUploadResponse>('/videos/uploads/init', {
        method: 'POST',
        token: owner.accessToken,
        body: {
          fileName: 'manual-flow-clip.mp4',
          mimeType: 'video/mp4',
          fileSize: sampleMp4.byteLength,
          title: 'Manual Flow Demo Video',
        },
      });
      assertStatus(res.status, 201, 'initiate upload', res.data);
      assertCondition(res.data.status === 'DRAFT', `expected DRAFT, got ${res.data.status}`);
      assertCondition(res.data.shortCode.length === 11, `expected 11-char shortCode, got ${res.data.shortCode}`);
      videoId = res.data.videoId;
      shortCode = res.data.shortCode;
    });

    await runner.step('unhappy', 'Public metadata/stream/download/thumbnail reject DRAFT video (409)', async () => {
      for (const suffix of ['', '/stream', '/download', '/thumbnail']) {
        const res = await apiRequest(`/videos/${shortCode}${suffix}`);
        assertStatus(res.status, 409, `public GET /videos/${shortCode}${suffix} while DRAFT`, res.data);
      }
    });

    await runner.step('unhappy', 'Non-owner user is forbidden from presign, list parts, complete, status, and abort (403)', async () => {
      const presign = await apiRequest(`/videos/${videoId}/uploads/parts`, {
        method: 'POST',
        token: intruder.accessToken,
        body: { partNumber: 1 },
      });
      assertStatus(presign.status, 403, 'non-owner presign', presign.data);

      const list = await apiRequest(`/videos/${videoId}/uploads/parts`, {
        token: intruder.accessToken,
      });
      assertStatus(list.status, 403, 'non-owner list parts', list.data);

      const complete = await apiRequest(`/videos/${videoId}/uploads/complete`, {
        method: 'POST',
        token: intruder.accessToken,
        body: { parts: [{ partNumber: 1, etag: '"fake"' }] },
      });
      assertStatus(complete.status, 403, 'non-owner complete', complete.data);

      const status = await apiRequest(`/videos/${videoId}/status`, {
        token: intruder.accessToken,
      });
      assertStatus(status.status, 403, 'non-owner status', status.data);

      const abort = await apiRequest(`/videos/${videoId}/uploads/abort`, {
        method: 'POST',
        token: intruder.accessToken,
      });
      assertStatus(abort.status, 403, 'non-owner abort', abort.data);
    });

    await runner.step('happy', 'POST /videos/:id/uploads/parts returns presigned URL for part 1 (200)', async () => {
      const res = await apiRequest<PresignPartResponse>(
        `/videos/${videoId}/uploads/parts`,
        {
          method: 'POST',
          token: owner.accessToken,
          body: { partNumber: 1 },
        },
      );
      assertStatus(res.status, 200, 'presign part 1', res.data);
      assertCondition(res.data.partNumber === 1, 'partNumber mismatch');
      assertCondition(res.data.url.startsWith('http'), 'invalid presigned URL');
      presignedUrl = res.data.url;
    });

    await runner.step('happy', 'Direct PUT to MinIO presigned URL uploads video bytes and returns ETag (200)', async () => {
      const put = await uploadToPresignedUrl(presignedUrl, sampleMp4, 'video/mp4');
      assertStatus(put.status, 200, 'direct S3/MinIO part PUT', put.body);
      assertCondition(put.etag.length > 0, 'missing ETag header from MinIO');
      part1Etag = put.etag;
    });

    await runner.step('happy', 'GET /videos/:id/uploads/parts lists uploaded part 1 for resume (200)', async () => {
      const res = await apiRequest<ListPartsResponse>(
        `/videos/${videoId}/uploads/parts`,
        { token: owner.accessToken },
      );
      assertStatus(res.status, 200, 'list uploaded parts', res.data);
      assertCondition(res.data.parts.length === 1, `expected 1 part, got ${res.data.parts.length}`);
      assertCondition(res.data.parts[0].partNumber === 1, 'listed partNumber mismatch');
      assertCondition(res.data.parts[0].size === sampleMp4.byteLength, 'listed part size mismatch');
    });

    await runner.step('happy', 'POST /videos/:id/uploads/complete transitions to PROCESSING and is idempotent (202)', async () => {
      const first = await apiRequest<CompleteResponse>(
        `/videos/${videoId}/uploads/complete`,
        {
          method: 'POST',
          token: owner.accessToken,
          body: { parts: [{ partNumber: 1, etag: part1Etag }] },
        },
      );
      assertStatus(first.status, 202, 'complete upload', first.data);
      assertCondition(
        first.data.status === 'PROCESSING' || first.data.status === 'READY',
        `unexpected status after complete: ${first.data.status}`,
      );

      const second = await apiRequest<CompleteResponse>(
        `/videos/${videoId}/uploads/complete`,
        {
          method: 'POST',
          token: owner.accessToken,
          body: { parts: [{ partNumber: 1, etag: part1Etag }] },
        },
      );
      assertStatus(second.status, 202, 'idempotent repeat complete', second.data);
    });

    await runner.step('happy', 'Poll GET /videos/:id/status until video-worker marks video READY with metadata', async () => {
      const deadline = Date.now() + 30_000;
      let latest: VideoStatusResponse | null = null;

      while (Date.now() < deadline) {
        const res = await apiRequest<VideoStatusResponse>(
          `/videos/${videoId}/status`,
          { token: owner.accessToken },
        );
        assertStatus(res.status, 200, 'poll video status', res.data);
        latest = res.data;

        if (latest.status === 'READY') {
          break;
        }
        if (latest.status === 'FAILED') {
          throw new Error(`Worker unexpectedly marked video FAILED: ${latest.processingError}`);
        }
        await sleep(500);
      }

      assertCondition(latest !== null && latest.status === 'READY', `timed out waiting for READY (last=${latest?.status})`);
      assertCondition(
        typeof latest.durationSeconds === 'number' && latest.durationSeconds > 0,
        `expected positive durationSeconds, got ${latest.durationSeconds}`,
      );
      assertCondition(latest.width === 320 && latest.height === 180, `expected 320x180, got ${latest.width}x${latest.height}`);
      assertCondition(latest.thumbnailUrl === `/videos/${shortCode}/thumbnail`, 'unexpected thumbnailUrl');
      assertCondition(latest.streamUrl === `/videos/${shortCode}/stream`, 'unexpected streamUrl');
      assertCondition(latest.downloadUrl === `/videos/${shortCode}/download`, 'unexpected downloadUrl');
    });

    await runner.step('happy', 'GET /videos/:shortCode returns public metadata anonymously (200)', async () => {
      const res = await apiRequest<VideoStatusResponse>(`/videos/${shortCode}`);
      assertStatus(res.status, 200, 'public video metadata', res.data);
      assertCondition(res.data.status === 'READY', 'expected READY public status');
      assertCondition(res.data.shortCode === shortCode, 'shortCode mismatch');
    });

    await runner.step('happy', 'GET /videos/:shortCode/stream serves RFC 9110 byte range (206)', async () => {
      const res = await apiRequest(`/videos/${shortCode}/stream`, {
        headers: { Range: 'bytes=0-1023' },
        expectBinary: true,
      });
      assertStatus(res.status, 206, 'byte-range stream');
      assertCondition(res.headers.get('accept-ranges') === 'bytes', 'missing Accept-Ranges: bytes');
      assertCondition(
        res.headers.get('content-range') === `bytes 0-1023/${sampleMp4.byteLength}`,
        `unexpected Content-Range: ${res.headers.get('content-range')}`,
      );
      assertCondition(res.buffer?.byteLength === 1024, `expected 1024 bytes, got ${res.buffer?.byteLength}`);
    });

    await runner.step('unhappy', 'GET /videos/:shortCode/stream rejects out-of-bounds Range (416)', async () => {
      const res = await apiRequest(`/videos/${shortCode}/stream`, {
        headers: { Range: 'bytes=999999999-' },
      });
      assertStatus(res.status, 416, 'out-of-bounds byte range', res.data);
      assertCondition(
        res.headers.get('content-range') === `bytes */${sampleMp4.byteLength}`,
        `unexpected 416 Content-Range: ${res.headers.get('content-range')}`,
      );
    });

    await runner.step('happy', 'GET /videos/:shortCode/download returns full attachment matching uploaded size (200)', async () => {
      const res = await apiRequest(`/videos/${shortCode}/download`, {
        expectBinary: true,
      });
      assertStatus(res.status, 200, 'video download');
      const disposition = res.headers.get('content-disposition') ?? '';
      assertCondition(
        disposition.toLowerCase().startsWith('attachment;'),
        `expected attachment Content-Disposition, got "${disposition}"`,
      );
      assertCondition(
        res.buffer?.byteLength === sampleMp4.byteLength,
        `expected ${sampleMp4.byteLength} bytes, got ${res.buffer?.byteLength}`,
      );
    });

    await runner.step('happy', 'GET /videos/:shortCode/thumbnail returns valid JPEG image with cache headers (200)', async () => {
      const res = await apiRequest(`/videos/${shortCode}/thumbnail`, {
        expectBinary: true,
      });
      assertStatus(res.status, 200, 'video thumbnail');
      assertCondition(
        (res.headers.get('content-type') ?? '').includes('image/jpeg'),
        `expected image/jpeg, got ${res.headers.get('content-type')}`,
      );
      assertCondition(
        (res.headers.get('cache-control') ?? '').includes('max-age=86400'),
        `unexpected Cache-Control: ${res.headers.get('cache-control')}`,
      );
      assertCondition(
        res.buffer !== undefined &&
          res.buffer.byteLength > 100 &&
          res.buffer[0] === 0xff &&
          res.buffer[1] === 0xd8 &&
          res.buffer[2] === 0xff,
        'thumbnail response does not start with JPEG magic bytes (FF D8 FF)',
      );
    });
  },
);
