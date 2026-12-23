import { createConfirmedUserAndLogin, uniqueEmail } from './lib/fixtures.ts';
import { apiRequest, ensureApiReachable } from './lib/http.ts';
import {
  ensureMailpitReachable,
  extractTokenFromEmail,
  listEmailsForRecipient,
  waitForEmail,
} from './lib/mailpit.ts';
import {
  assertCondition,
  assertStatus,
  runFlowMain,
  sleep,
} from './lib/runner.ts';

await runFlowMain('02 — Password Reset (Forgot, Reset, Session Revocation & Login Verification)', async (runner) => {
  await ensureApiReachable();
  await ensureMailpitReachable();

  const oldPassword = 'OldPassword123!';
  const newPassword = 'NewPassword456!';
  const unknownEmail = uniqueEmail('ghost-user');

  let userEmail = '';
  let preResetRefreshToken = '';
  let resetToken = '';

  await runner.step('unhappy', 'POST /auth/forgot-password returns neutral 204 for unknown email without sending mail', async () => {
    const res = await apiRequest('/auth/forgot-password', {
      method: 'POST',
      body: { email: unknownEmail },
    });
    assertStatus(res.status, 204, 'forgot-password for unknown email', res.data);

    await sleep(500);
    const mails = await listEmailsForRecipient(unknownEmail);
    assertCondition(
      mails.length === 0,
      `expected no email for unknown address, found ${mails.length}`,
    );
  });

  await runner.step('happy', 'Register, confirm, and log in user with initial password', async () => {
    const session = await createConfirmedUserAndLogin('reset-flow', oldPassword);
    userEmail = session.email;
    preResetRefreshToken = session.refreshToken;
  });

  await runner.step('unhappy', 'POST /auth/login fails with wrong password before reset (401)', async () => {
    const res = await apiRequest('/auth/login', {
      method: 'POST',
      body: { email: userEmail, password: 'DefinitelyWrongPassword!' },
    });
    assertStatus(res.status, 401, 'wrong password before reset', res.data);
  });

  await runner.step('happy', 'POST /auth/forgot-password sends password reset email via Mailpit (204)', async () => {
    const res = await apiRequest('/auth/forgot-password', {
      method: 'POST',
      body: { email: userEmail },
    });
    assertStatus(res.status, 204, 'forgot-password for valid user', res.data);

    const mail = await waitForEmail(userEmail, { subjectIncludes: 'reset' });
    resetToken = extractTokenFromEmail(mail, '/auth/reset-password');
    assertCondition(resetToken.length > 10, 'extracted reset token too short');
  });

  await runner.step('unhappy', 'POST /auth/reset-password rejects invalid token (401)', async () => {
    const res = await apiRequest('/auth/reset-password', {
      method: 'POST',
      body: { token: 'invalid-reset-token', new_password: newPassword },
    });
    assertStatus(res.status, 401, 'invalid reset token', res.data);
  });

  await runner.step('unhappy', 'POST /auth/reset-password rejects password shorter than 8 chars (400)', async () => {
    const res = await apiRequest('/auth/reset-password', {
      method: 'POST',
      body: { token: resetToken, new_password: 'short' },
    });
    assertStatus(res.status, 400, 'weak new password', res.data);
  });

  await runner.step('happy', 'POST /auth/reset-password updates password with valid token (204)', async () => {
    const res = await apiRequest('/auth/reset-password', {
      method: 'POST',
      body: { token: resetToken, new_password: newPassword },
    });
    assertStatus(res.status, 204, 'reset password', res.data);
  });

  await runner.step('unhappy', 'POST /auth/reset-password rejects reused reset token (401)', async () => {
    const res = await apiRequest('/auth/reset-password', {
      method: 'POST',
      body: { token: resetToken, new_password: 'AnotherPassword789!' },
    });
    assertStatus(res.status, 401, 'reused reset token', res.data);
  });

  await runner.step('unhappy', 'POST /auth/refresh rejects pre-reset session token (revoked on reset, 401)', async () => {
    const res = await apiRequest('/auth/refresh', {
      method: 'POST',
      body: { refresh_token: preResetRefreshToken },
    });
    assertStatus(res.status, 401, 'pre-reset refresh token after password reset', res.data);
  });

  await runner.step('unhappy', 'POST /auth/login rejects OLD password after reset (401)', async () => {
    const res = await apiRequest('/auth/login', {
      method: 'POST',
      body: { email: userEmail, password: oldPassword },
    });
    assertStatus(res.status, 401, 'login with old password', res.data);
  });

  await runner.step('happy', 'POST /auth/login succeeds with NEW password and accesses /auth/me (200)', async () => {
    const login = await apiRequest<{ access_token: string; refresh_token: string }>(
      '/auth/login',
      {
        method: 'POST',
        body: { email: userEmail, password: newPassword },
      },
    );
    assertStatus(login.status, 200, 'login with new password', login.data);
    assertCondition(Boolean(login.data.access_token), 'missing access_token');

    const me = await apiRequest<{ email: string }>('/auth/me', {
      token: login.data.access_token,
    });
    assertStatus(me.status, 200, 'GET /auth/me with new session', me.data);
    assertCondition(me.data.email === userEmail, 'email mismatch on /auth/me');
  });
});
