import {
  createConfirmedUserAndLogin,
  getCorruptedMp4Buffer,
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
}

interface PresignPartResponse {
  url: string;
}

interface VideoStatusResponse {
  id: string;
  shortCode: string;
  status: string;
  processingError: string | null;
}

const TEN_GIB_PLUS_ONE = 10_737_418_241;

await runFlowMain(
  '04 — Video Unhappy Paths (Validation, Upload Abort & Worker Processing Failure)',
  async (runner) => {
    await ensureApiReachable();
    await ensureMailpitReachable();

    const corruptedBytes = getCorruptedMp4Buffer();
    let owner!: ConfirmedUserSession;
    let abortedVideoId = '';
    let failedVideoId = '';
    let failedShortCode = '';

    await runner.step('happy', 'Provision confirmed user for video error flows', async () => {
      owner = await createConfirmedUserAndLogin('video-errors');
    });

    await runner.step('unhappy', 'POST /videos/uploads/init rejects unauthenticated request (401)', async () => {
      const res = await apiRequest('/videos/uploads/init', {
        method: 'POST',
        body: {
          fileName: 'unauth.mp4',
          mimeType: 'video/mp4',
          fileSize: 1024,
        },
      });
      assertStatus(res.status, 401, 'unauthenticated init', res.data);
    });

    await runner.step('unhappy', 'POST /videos/uploads/init rejects disallowed MIME type (400)', async () => {
      const res = await apiRequest('/videos/uploads/init', {
        method: 'POST',
        token: owner.accessToken,
        body: {
          fileName: 'notes.txt',
          mimeType: 'text/plain',
          fileSize: 1024,
        },
      });
      assertStatus(res.status, 400, 'disallowed MIME type', res.data);
    });

    await runner.step('unhappy', 'POST /videos/uploads/init rejects fileSize > 10 GiB (400)', async () => {
      const res = await apiRequest('/videos/uploads/init', {
        method: 'POST',
        token: owner.accessToken,
        body: {
          fileName: 'huge.mp4',
          mimeType: 'video/mp4',
          fileSize: TEN_GIB_PLUS_ONE,
        },
      });
      assertStatus(res.status, 400, 'oversized fileSize', res.data);
    });

    await runner.step('unhappy', 'GET /videos/:shortCode returns 404 for unknown shortCode', async () => {
      const res = await apiRequest('/videos/NoSuchVid99');
      assertStatus(res.status, 404, 'unknown shortCode', res.data);
    });

    await runner.step('happy', 'Initiate DRAFT upload, upload part 1, then abort via POST /videos/:id/uploads/abort (204)', async () => {
      const init = await apiRequest<InitUploadResponse>('/videos/uploads/init', {
        method: 'POST',
        token: owner.accessToken,
        body: {
          fileName: 'to-be-aborted.mp4',
          mimeType: 'video/mp4',
          fileSize: corruptedBytes.byteLength,
        },
      });
      assertStatus(init.status, 201, 'init abortable upload', init.data);
      abortedVideoId = init.data.videoId;

      const presign = await apiRequest<PresignPartResponse>(
        `/videos/${abortedVideoId}/uploads/parts`,
        {
          method: 'POST',
          token: owner.accessToken,
          body: { partNumber: 1 },
        },
      );
      assertStatus(presign.status, 200, 'presign abortable part 1', presign.data);

      const put = await uploadToPresignedUrl(presign.data.url, corruptedBytes, 'video/mp4');
      assertStatus(put.status, 200, 'upload abortable part 1', put.body);

      const abort = await apiRequest(`/videos/${abortedVideoId}/uploads/abort`, {
        method: 'POST',
        token: owner.accessToken,
      });
      assertStatus(abort.status, 204, 'abort upload', abort.data);
    });

    await runner.step('unhappy', 'Aborted video returns 404 on status and complete', async () => {
      const status = await apiRequest(`/videos/${abortedVideoId}/status`, {
        token: owner.accessToken,
      });
      assertStatus(status.status, 404, 'status after abort', status.data);

      const complete = await apiRequest(`/videos/${abortedVideoId}/uploads/complete`, {
        method: 'POST',
        token: owner.accessToken,
        body: { parts: [{ partNumber: 1, etag: '"deadbeef"' }] },
      });
      assertStatus(complete.status, 404, 'complete after abort', complete.data);
    });

    await runner.step('unhappy', 'Corrupted MP4 upload triggers video-worker FAILED status with sanitized error', async () => {
      const init = await apiRequest<InitUploadResponse>('/videos/uploads/init', {
        method: 'POST',
        token: owner.accessToken,
        body: {
          fileName: 'corrupted.mp4',
          mimeType: 'video/mp4',
          fileSize: corruptedBytes.byteLength,
          title: 'Corrupted Video Test',
        },
      });
      assertStatus(init.status, 201, 'init corrupted video', init.data);
      failedVideoId = init.data.videoId;
      failedShortCode = init.data.shortCode;

      const presign = await apiRequest<PresignPartResponse>(
        `/videos/${failedVideoId}/uploads/parts`,
        {
          method: 'POST',
          token: owner.accessToken,
          body: { partNumber: 1 },
        },
      );
      assertStatus(presign.status, 200, 'presign corrupted part 1', presign.data);

      const put = await uploadToPresignedUrl(presign.data.url, corruptedBytes, 'video/mp4');
      assertStatus(put.status, 200, 'upload corrupted part 1', put.body);

      const complete = await apiRequest(`/videos/${failedVideoId}/uploads/complete`, {
        method: 'POST',
        token: owner.accessToken,
        body: { parts: [{ partNumber: 1, etag: put.etag }] },
      });
      assertStatus(complete.status, 202, 'complete corrupted video', complete.data);

      const deadline = Date.now() + 30_000;
      let latest: VideoStatusResponse | null = null;
      while (Date.now() < deadline) {
        const res = await apiRequest<VideoStatusResponse>(
          `/videos/${failedVideoId}/status`,
          { token: owner.accessToken },
        );
        assertStatus(res.status, 200, 'poll corrupted video status', res.data);
        latest = res.data;
        if (latest.status === 'FAILED') {
          break;
        }
        if (latest.status === 'READY') {
          throw new Error('Worker unexpectedly marked corrupted bytes as READY');
        }
        await sleep(500);
      }

      assertCondition(latest !== null && latest.status === 'FAILED', `expected FAILED, last=${latest?.status}`);
      assertCondition(
        typeof latest.processingError === 'string' && latest.processingError.length > 0,
        'expected non-empty processingError on FAILED video',
      );
      assertCondition(
        !/X-Amz-Signature|X-Amz-Credential|X-Amz-Security-Token/i.test(
          latest.processingError,
        ),
        `processingError leaked presigned query credentials: ${latest.processingError}`,
      );
    });

    await runner.step('unhappy', 'Public metadata/stream/download/thumbnail reject FAILED video (409)', async () => {
      for (const suffix of ['', '/stream', '/download', '/thumbnail']) {
        const res = await apiRequest(`/videos/${failedShortCode}${suffix}`);
        assertStatus(res.status, 409, `public GET /videos/${failedShortCode}${suffix} while FAILED`, res.data);
      }
    });
  },
);
