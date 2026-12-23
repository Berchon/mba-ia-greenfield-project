import {
  buildContentDispositionAttachment,
  deriveTitleFromFileName,
  deriveVideoExtension,
  sanitizeBaseFileName,
} from './video-filename.util';
import {
  DEFAULT_UNTITLED_VIDEO_TITLE,
  MAX_TITLE_LENGTH,
} from './videos.constants';

describe('video-filename.util', () => {
  describe('sanitizeBaseFileName', () => {
    it('should strip POSIX and Windows directories and traversal segments', () => {
      expect(sanitizeBaseFileName('/var/videos/../demo.mp4')).toBe('demo.mp4');
      expect(sanitizeBaseFileName('C:\\Users\\alice\\clip.webm')).toBe(
        'clip.webm',
      );
      expect(sanitizeBaseFileName('  .././folder/  movie.mov  ')).toBe(
        'movie.mov',
      );
    });

    it('should return an empty string when no valid segment remains', () => {
      expect(sanitizeBaseFileName('')).toBe('');
      expect(sanitizeBaseFileName('   /./../  ')).toBe('');
    });
  });

  describe('deriveVideoExtension', () => {
    it('should preserve allowlisted extensions case-insensitively', () => {
      expect(deriveVideoExtension('clip.MP4', 'video/webm')).toBe('mp4');
      expect(deriveVideoExtension('clip.m4v', 'video/mp4')).toBe('m4v');
      expect(deriveVideoExtension('clip.WEBM', 'video/mp4')).toBe('webm');
      expect(deriveVideoExtension('clip.mov', 'video/quicktime')).toBe('mov');
      expect(deriveVideoExtension('clip.QT', 'video/quicktime')).toBe('qt');
      expect(deriveVideoExtension('clip.mkv', 'video/x-matroska')).toBe('mkv');
    });

    it('should fall back to the MIME default extension for disallowed or missing extensions', () => {
      expect(deriveVideoExtension('clip.exe', 'video/mp4')).toBe('mp4');
      expect(deriveVideoExtension('no-extension', 'video/webm')).toBe('webm');
      expect(deriveVideoExtension('.mp4', 'video/quicktime')).toBe('mov');
      expect(deriveVideoExtension('trailing.', 'video/x-matroska')).toBe('mkv');
    });
  });

  describe('deriveTitleFromFileName', () => {
    it('should strip directory and extension to form a title', () => {
      expect(deriveTitleFromFileName('/tmp/my-awesome-video.mp4')).toBe(
        'my-awesome-video',
      );
      expect(deriveTitleFromFileName('noext')).toBe('noext');
    });

    it('should truncate titles to MAX_TITLE_LENGTH', () => {
      const longName = `${'a'.repeat(MAX_TITLE_LENGTH + 20)}.mp4`;
      expect(deriveTitleFromFileName(longName)).toHaveLength(MAX_TITLE_LENGTH);
    });

    it('should fall back to DEFAULT_UNTITLED_VIDEO_TITLE when stem is empty', () => {
      expect(deriveTitleFromFileName('')).toBe(DEFAULT_UNTITLED_VIDEO_TITLE);
      expect(deriveTitleFromFileName('   /../  ')).toBe(
        DEFAULT_UNTITLED_VIDEO_TITLE,
      );
    });
  });

  describe('buildContentDispositionAttachment', () => {
    it('should emit a plain attachment header for clean ASCII filenames', () => {
      expect(
        buildContentDispositionAttachment('my demo video.mp4', 'video/mp4'),
      ).toBe('attachment; filename="my demo video.mp4"');
    });

    it('should emit ASCII fallback and RFC 5987 UTF-8 filename* for Unicode names', () => {
      const header = buildContentDispositionAttachment(
        'café ação.mp4',
        'video/mp4',
      );

      expect(header).toBe(
        'attachment; filename="cafe acao.mp4"; filename*=UTF-8\'\'caf%C3%A9%20a%C3%A7%C3%A3o.mp4',
      );
    });

    it('should percent-encode RFC 5987 attr-char exceptions when filename* is emitted', () => {
      const header = buildContentDispositionAttachment(
        "vídeo (1)'s*test.webm",
        'video/webm',
      );

      expect(header).toContain("filename*=UTF-8''");
      expect(header).toContain('%281%29');
      expect(header).toContain('%27');
      expect(header).toContain('%2A');
    });

    it('should strip control characters and header-injection delimiters', () => {
      const header = buildContentDispositionAttachment(
        'bad\r\n"name";evil\u0000\u007f.mp4',
        'video/mp4',
      );

      expect(header).toBe('attachment; filename="badnameevil.mp4"');
      // eslint-disable-next-line no-control-regex
      expect(header).not.toMatch(/[\r\n\u0000\u007f]/);

      const backslashHeader = buildContentDispositionAttachment(
        'dir\\clip.mp4',
        'video/mp4',
      );
      expect(backslashHeader).toBe('attachment; filename="clip.mp4"');
    });

    it('should fall back to video.<ext> when input is empty or leaves no ASCII stem', () => {
      expect(buildContentDispositionAttachment('', 'video/webm')).toBe(
        'attachment; filename="video.webm"',
      );
      expect(buildContentDispositionAttachment('', 'unknown/type')).toBe(
        'attachment; filename="video.mp4"',
      );
      expect(buildContentDispositionAttachment('日本語.mp4', 'video/mp4')).toBe(
        'attachment; filename="video.mp4"; filename*=UTF-8\'\'%E6%97%A5%E6%9C%AC%E8%AA%9E.mp4',
      );
    });
  });
});
