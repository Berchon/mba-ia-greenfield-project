import {
  type AllowedVideoMimeType,
  DEFAULT_UNTITLED_VIDEO_TITLE,
  MAX_TITLE_LENGTH,
  MIME_TYPE_DEFAULT_EXTENSION,
} from './videos.constants';

const ALLOWED_VIDEO_EXTENSIONS = new Set([
  'mp4',
  'm4v',
  'webm',
  'mov',
  'qt',
  'mkv',
]);

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_REGEX = /[\u0000-\u001f\u007f]/g;
const DISALLOWED_HEADER_FILENAME_CHARS = /["\\/;]/g;
const NON_PRINTABLE_ASCII_REGEX = /[^\x20-\x7e]/g;
const HAS_NON_PRINTABLE_ASCII_REGEX = /[^\x20-\x7e]/;

export function sanitizeBaseFileName(fileName: string): string {
  const normalized = fileName.replace(/\\/g, '/');
  const segments = normalized
    .split('/')
    .map((segment) => segment.trim())
    .filter(
      (segment) => segment.length > 0 && segment !== '.' && segment !== '..',
    );
  return segments.length > 0 ? segments[segments.length - 1] : '';
}

export function deriveVideoExtension(
  fileName: string,
  mimeType: AllowedVideoMimeType,
): string {
  const baseName = sanitizeBaseFileName(fileName);
  const lastDot = baseName.lastIndexOf('.');
  if (lastDot > 0 && lastDot < baseName.length - 1) {
    const ext = baseName.slice(lastDot + 1).toLowerCase();
    if (ALLOWED_VIDEO_EXTENSIONS.has(ext)) {
      return ext;
    }
  }
  return MIME_TYPE_DEFAULT_EXTENSION[mimeType];
}

export function deriveTitleFromFileName(fileName: string): string {
  const baseName = sanitizeBaseFileName(fileName);
  const lastDot = baseName.lastIndexOf('.');
  const stem = (lastDot > 0 ? baseName.slice(0, lastDot) : baseName).trim();
  const truncated = stem.slice(0, MAX_TITLE_LENGTH).trim();
  return truncated.length > 0 ? truncated : DEFAULT_UNTITLED_VIDEO_TITLE;
}

function encodeRfc5987ValueChars(value: string): string {
  return encodeURIComponent(value).replace(
    /['()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/**
 * Builds an RFC 6266 `Content-Disposition: attachment` header value with a
 * path-stripped, control-character-free ASCII fallback `filename` and an
 * optional `filename*=UTF-8''...` parameter when the filename contains
 * non-ASCII characters.
 */
export function buildContentDispositionAttachment(
  originalFilename: string,
  mimeType: string,
): string {
  const fallbackExt =
    MIME_TYPE_DEFAULT_EXTENSION[mimeType as AllowedVideoMimeType] ?? 'mp4';
  const defaultFilename = `video.${fallbackExt}`;

  const cleanedUnicode = sanitizeBaseFileName(originalFilename)
    .replace(CONTROL_CHARS_REGEX, '')
    .replace(DISALLOWED_HEADER_FILENAME_CHARS, '')
    .replace(/\s+/g, ' ')
    .trim();

  const hasNonAscii = HAS_NON_PRINTABLE_ASCII_REGEX.test(cleanedUnicode);

  const asciiCandidate = cleanedUnicode
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(NON_PRINTABLE_ASCII_REGEX, '')
    .replace(/\s+/g, ' ')
    .trim();

  const hasUsableStem =
    asciiCandidate.length > 0 && !asciiCandidate.startsWith('.');

  const asciiFilename = hasUsableStem ? asciiCandidate : defaultFilename;

  if (hasNonAscii && cleanedUnicode.length > 0) {
    return `attachment; filename="${asciiFilename}"; filename*=UTF-8''${encodeRfc5987ValueChars(cleanedUnicode)}`;
  }

  return `attachment; filename="${asciiFilename}"`;
}
