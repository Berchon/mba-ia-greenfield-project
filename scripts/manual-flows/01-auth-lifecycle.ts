import { uniqueEmail } from './lib/fixtures.ts';
import { apiRequest, ensureApiReachable } from './lib/http.ts';
import {
  ensureMailpitReachable,
  extractTokenFromEmail,
  waitForEmail,
} from './lib/mailpit.ts';
import {
  assertCondition,
  assertStatus,
  runFlowMain,
} from './lib/runner.ts';

interface AuthTokens {
  access_token: string;
  refresh_token: string;
}

await runFlowMain('01 — Auth Lifecycle (Register, Confirm, Login, Refresh, Logout)', async (runner) => {
  await ensureApiReachable();
  await ensureMailpitReachable();

  const email = uniqueEmail('auth-flow');
  const password = 'StrongPassword123!';
  let userId = '';
  let firstEmailId = '';
  let supersededToken = '';
  let activeConfirmToken = '';
  let tokens: AuthTokens = { access_token: '', refresh_token: '' };
  let rotatedTokens: AuthTokens = { access_token: '', refresh_token: '' };

  await runner.step('unhappy', 'POST /auth/register rejects invalid email & short password (400)', async () => {
    const res = await apiRequest('/auth/register', {
      method: 'POST',
      body: { email: 'not-an-email', password: '123' },
    });
    assertStatus(res.status, 400, 'invalid registration payload', res.data);
  });

  await runner.step('happy', `POST /auth/register creates user ${email} (201)`, async () => {
    const res = await apiRequest<{ id: string; email: string }>('/auth/register', {
      method: 'POST',
      body: { email, password },
    });
    assertStatus(res.status, 201, 'register user', res.data);
    assertCondition(typeof res.data.id === 'string' && res.data.id.length > 0, 'missing user id');
    assertCondition(res.data.email === email, 'returned email mismatch');
    userId = res.data.id;
  });

  await runner.step('unhappy', 'POST /auth/register rejects duplicate email (409)', async () => {
    const res = await apiRequest('/auth/register', {
      method: 'POST',
      body: { email, password },
    });
    assertStatus(res.status, 409, 'duplicate email registration', res.data);
  });

  await runner.step('unhappy', 'POST /auth/login blocks unconfirmed user (403)', async () => {
    const res = await apiRequest('/auth/login', {
      method: 'POST',
      body: { email, password },
    });
    assertStatus(res.status, 403, 'login before email confirmation', res.data);
  });

  await runner.step('unhappy', 'GET /auth/confirm-email rejects invalid token (401)', async () => {
    const res = await apiRequest('/auth/confirm-email?token=totally-invalid-token');
    assertStatus(res.status, 401, 'invalid confirmation token', res.data);
  });

  await runner.step('happy', 'Capture initial confirmation email from Mailpit', async () => {
    const mail = await waitForEmail(email, { subjectIncludes: 'confirm' });
    firstEmailId = mail.id;
    supersededToken = extractTokenFromEmail(mail, '/auth/confirm-email');
    assertCondition(supersededToken.length > 10, 'extracted token too short');
  });

  await runner.step('happy', 'POST /auth/resend-confirmation sends fresh email and invalidates old token (204)', async () => {
    const res = await apiRequest('/auth/resend-confirmation', {
      method: 'POST',
      body: { email },
    });
    assertStatus(res.status, 204, 'resend confirmation', res.data);

    const freshMail = await waitForEmail(email, {
      subjectIncludes: 'confirm',
      excludeIds: new Set([firstEmailId]),
    });
    activeConfirmToken = extractTokenFromEmail(freshMail, '/auth/confirm-email');
    assertCondition(
      activeConfirmToken !== supersededToken,
      'expected resend to issue a new confirmation token',
    );
  });

  await runner.step('unhappy', 'GET /auth/confirm-email rejects superseded token after resend (401)', async () => {
    const res = await apiRequest(
      `/auth/confirm-email?token=${encodeURIComponent(supersededToken)}`,
    );
    assertStatus(res.status, 401, 'superseded confirmation token', res.data);
  });

  await runner.step('happy', 'GET /auth/confirm-email confirms account with latest token (204)', async () => {
    const res = await apiRequest(
      `/auth/confirm-email?token=${encodeURIComponent(activeConfirmToken)}`,
    );
    assertStatus(res.status, 204, 'confirm email', res.data);
  });

  await runner.step('unhappy', 'GET /auth/confirm-email rejects already-used token (401)', async () => {
    const res = await apiRequest(
      `/auth/confirm-email?token=${encodeURIComponent(activeConfirmToken)}`,
    );
    assertStatus(res.status, 401, 'reused confirmation token', res.data);
  });

  await runner.step('unhappy', 'POST /auth/login rejects wrong password (401)', async () => {
    const res = await apiRequest('/auth/login', {
      method: 'POST',
      body: { email, password: 'WrongPassword999!' },
    });
    assertStatus(res.status, 401, 'wrong password login', res.data);
  });

  await runner.step('happy', 'POST /auth/login succeeds for confirmed user (200)', async () => {
    const res = await apiRequest<AuthTokens>('/auth/login', {
      method: 'POST',
      body: { email, password },
    });
    assertStatus(res.status, 200, 'valid login', res.data);
    assertCondition(Boolean(res.data.access_token), 'missing access_token');
    assertCondition(Boolean(res.data.refresh_token), 'missing refresh_token');
    tokens = res.data;
  });

  await runner.step('unhappy', 'GET /auth/me rejects missing and invalid Bearer tokens (401)', async () => {
    const noAuth = await apiRequest('/auth/me');
    assertStatus(noAuth.status, 401, 'GET /auth/me without token', noAuth.data);

    const badAuth = await apiRequest('/auth/me', { token: 'invalid.jwt.token' });
    assertStatus(badAuth.status, 401, 'GET /auth/me with invalid token', badAuth.data);
  });

  await runner.step('happy', 'GET /auth/me returns authenticated user profile (200)', async () => {
    const res = await apiRequest<{ sub: string; email: string }>('/auth/me', {
      token: tokens.access_token,
    });
    assertStatus(res.status, 200, 'GET /auth/me', res.data);
    assertCondition(res.data.sub === userId, 'sub mismatch');
    assertCondition(res.data.email === email, 'email mismatch');
  });

  await runner.step('happy', 'POST /auth/refresh rotates refresh token pair (200)', async () => {
    const res = await apiRequest<AuthTokens>('/auth/refresh', {
      method: 'POST',
      body: { refresh_token: tokens.refresh_token },
    });
    assertStatus(res.status, 200, 'POST /auth/refresh', res.data);
    assertCondition(Boolean(res.data.access_token), 'missing rotated access_token');
    assertCondition(
      Boolean(res.data.refresh_token) && res.data.refresh_token !== tokens.refresh_token,
      'expected a new rotated refresh_token',
    );
    rotatedTokens = res.data;
  });

  await runner.step('happy', 'POST /auth/logout revokes all active refresh tokens (204)', async () => {
    const res = await apiRequest('/auth/logout', {
      method: 'POST',
      token: rotatedTokens.access_token,
    });
    assertStatus(res.status, 204, 'POST /auth/logout', res.data);
  });

  await runner.step('unhappy', 'POST /auth/refresh rejects revoked token after logout (401)', async () => {
    const res = await apiRequest('/auth/refresh', {
      method: 'POST',
      body: { refresh_token: rotatedTokens.refresh_token },
    });
    assertStatus(res.status, 401, 'refresh after logout', res.data);
  });
});
