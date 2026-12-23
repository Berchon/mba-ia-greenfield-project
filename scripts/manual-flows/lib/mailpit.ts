import { sleep } from './runner.ts';

export const MAILPIT_BASE_URL = (
  process.env.MAILPIT_BASE_URL ?? 'http://localhost:8025'
).replace(/\/+$/, '');

interface MailpitAddress {
  Name: string;
  Address: string;
}

interface MailpitMessageSummary {
  ID: string;
  Subject: string;
  To: MailpitAddress[];
  Created: string;
}

interface MailpitMessagesResponse {
  messages?: MailpitMessageSummary[];
}

interface MailpitMessageDetail {
  ID: string;
  Subject: string;
  HTML: string;
  Text: string;
}

export interface CapturedEmail {
  id: string;
  subject: string;
  html: string;
  text: string;
}

export async function ensureMailpitReachable(): Promise<void> {
  try {
    const res = await fetch(`${MAILPIT_BASE_URL}/api/v1/info`);
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
  } catch (err: unknown) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Mailpit is not reachable at ${MAILPIT_BASE_URL} (${detail}). Run 'make up' first.`,
    );
  }
}

export async function listEmailsForRecipient(
  email: string,
): Promise<MailpitMessageSummary[]> {
  const query = encodeURIComponent(`to:${email}`);
  const res = await fetch(`${MAILPIT_BASE_URL}/api/v1/search?query=${query}`);
  if (!res.ok) {
    throw new Error(`Mailpit search failed with HTTP ${res.status}`);
  }
  const payload = (await res.json()) as MailpitMessagesResponse;
  return payload.messages ?? [];
}

export async function waitForEmail(
  recipient: string,
  options: {
    subjectIncludes?: string;
    excludeIds?: Set<string>;
    timeoutMs?: number;
  } = {},
): Promise<CapturedEmail> {
  const timeoutMs = options.timeoutMs ?? 15_000;
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const messages = await listEmailsForRecipient(recipient);
    const match = messages.find((msg) => {
      if (options.excludeIds?.has(msg.ID)) {
        return false;
      }
      if (
        options.subjectIncludes &&
        !msg.Subject.toLowerCase().includes(
          options.subjectIncludes.toLowerCase(),
        )
      ) {
        return false;
      }
      return true;
    });

    if (match) {
      const detailRes = await fetch(
        `${MAILPIT_BASE_URL}/api/v1/message/${encodeURIComponent(match.ID)}`,
      );
      if (!detailRes.ok) {
        throw new Error(
          `Failed to load Mailpit message ${match.ID}: HTTP ${detailRes.status}`,
        );
      }
      const detail = (await detailRes.json()) as MailpitMessageDetail;
      return {
        id: detail.ID,
        subject: detail.Subject,
        html: detail.HTML,
        text: detail.Text,
      };
    }

    await sleep(300);
  }

  throw new Error(
    `Timed out waiting for email to ${recipient}` +
      (options.subjectIncludes ? ` matching "${options.subjectIncludes}"` : ''),
  );
}

export function extractTokenFromEmail(
  email: CapturedEmail,
  expectedPathFragment: string,
): string {
  const body = email.html || email.text;
  const escapedPath = expectedPathFragment.replace(
    /[.*+?^${}()|[\]\\]/g,
    '\\$&',
  );
  const regex = new RegExp(`${escapedPath}\\?token=([^"'&\\s<>]+)`, 'i');
  const match = body.match(regex);
  if (!match?.[1]) {
    throw new Error(
      `Could not extract token for "${expectedPathFragment}" from email "${email.subject}"`,
    );
  }
  return decodeURIComponent(match[1]);
}
