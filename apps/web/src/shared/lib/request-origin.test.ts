import { describe, expect, it } from 'vitest';
import { getRequestOrigin } from './request-origin';

describe('getRequestOrigin', () => {
  it('uses the public host and the scheme the edge saw', () => {
    expect(
      getRequestOrigin(new Headers({ host: 'app.example.com', 'x-forwarded-proto': 'https' })),
    ).toBe('https://app.example.com');
  });

  it('keeps the port and defaults to http without a forwarded scheme', () => {
    expect(getRequestOrigin(new Headers({ host: 'localhost:3100' }))).toBe('http://localhost:3100');
  });

  it('takes the first value of a forwarded chain', () => {
    expect(
      getRequestOrigin(new Headers({ host: 'example.com', 'x-forwarded-proto': 'https, http' })),
    ).toBe('https://example.com');
  });

  it('ignores X-Forwarded-Host, which the client controls', () => {
    expect(
      getRequestOrigin(new Headers({ host: 'example.com', 'x-forwarded-host': 'evil.test' })),
    ).toBe('http://example.com');
  });

  it.each([[{}], [{ host: 'evil.test/path' }], [{ host: 'user@evil.test' }], [{ host: '' }]])(
    'falls back to localhost for %o',
    (init) => {
      expect(getRequestOrigin(new Headers(init))).toBe('http://localhost:3000');
    },
  );

  it('ignores an unknown scheme', () => {
    expect(
      getRequestOrigin(new Headers({ host: 'example.com', 'x-forwarded-proto': 'javascript' })),
    ).toBe('http://example.com');
  });
});
