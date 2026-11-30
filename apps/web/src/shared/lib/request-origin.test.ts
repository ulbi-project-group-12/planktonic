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

  it.each([['example.com:99999'], ['[1:2:3]'], ['[1:2:3]:3000']])(
    'falls back to localhost for a host no URL can hold: %s',
    (host) => {
      expect(getRequestOrigin(new Headers({ host }))).toBe('http://localhost:3000');
    },
  );

  it('keeps a valid IPv6 literal with its port', () => {
    expect(getRequestOrigin(new Headers({ host: '[::1]:3000' }))).toBe('http://[::1]:3000');
    expect(
      getRequestOrigin(new Headers({ host: '[2001:DB8::1]', 'x-forwarded-proto': 'https' })),
    ).toBe('https://[2001:db8::1]');
  });

  it('keeps the highest valid port and normalises the default one', () => {
    expect(getRequestOrigin(new Headers({ host: 'example.com:65535' }))).toBe(
      'http://example.com:65535',
    );
    expect(
      getRequestOrigin(new Headers({ host: 'Example.COM:443', 'x-forwarded-proto': 'https' })),
    ).toBe('https://example.com');
  });

  it('ignores an unknown scheme', () => {
    expect(
      getRequestOrigin(new Headers({ host: 'example.com', 'x-forwarded-proto': 'javascript' })),
    ).toBe('http://example.com');
  });
});
