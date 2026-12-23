import { randomBytes } from 'node:crypto';

export function generateShortCode(): string {
  return randomBytes(9).toString('base64url').slice(0, 11);
}
