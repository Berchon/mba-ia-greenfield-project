export const INTERNAL_S3_CLIENT = Symbol('INTERNAL_S3_CLIENT');
export const PUBLIC_S3_CLIENT = Symbol('PUBLIC_S3_CLIENT');

export function buildVideoStorageKey(
  channelId: string,
  videoId: string,
  ext: string,
): string {
  const normalizedExt = ext.replace(/^\.+/, '').toLowerCase();
  return `${channelId}/${videoId}/original.${normalizedExt}`;
}

export function buildThumbnailStorageKey(
  channelId: string,
  videoId: string,
): string {
  return `${channelId}/${videoId}/thumbnail.jpg`;
}
