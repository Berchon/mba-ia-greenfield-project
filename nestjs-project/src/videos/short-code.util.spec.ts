import { generateShortCode } from './short-code.util';

describe('generateShortCode', () => {
  it('generates an 11-character Base64URL code', () => {
    const code = generateShortCode();

    expect(code).toMatch(/^[A-Za-z0-9_-]{11}$/);
  });

  it('generates unique codes across a batch of 1000', () => {
    const codes = new Set(
      Array.from({ length: 1000 }, () => generateShortCode()),
    );

    expect(codes.size).toBe(1000);
    for (const code of codes) {
      expect(code).toMatch(/^[A-Za-z0-9_-]{11}$/);
    }
  });
});
