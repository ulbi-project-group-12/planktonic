import { describe, expect, it } from 'vitest';
import { isSameRepository, parsePullRequestUrl } from './pull-request-url.js';

const BASE = 'https://github.com/acme/web.app/pull/12';

describe('parsePullRequestUrl (UL-334)', () => {
  it.each([
    BASE,
    `${BASE}/`,
    `${BASE}/files`,
    `${BASE}/changes`,
    `${BASE}/commits/0a1b2c`,
    `${BASE}/checks?check_run_id=1`,
    `${BASE}?diff=split#discussion_r1`,
    'HTTPS://GitHub.com/acme/web.app/pull/12',
  ])('reads %s', (url) => {
    expect(parsePullRequestUrl(url)).toEqual({ fullName: 'acme/web.app', number: 12 });
  });

  it.each([
    'http://github.com/acme/web/pull/12',
    'https://github.com.evil.example/acme/web/pull/12',
    'https://evil.example/github.com/acme/web/pull/12',
    'https://evil.example/https://github.com/acme/web/pull/12',
    'https://github.com@evil.example/acme/web/pull/12',
    'https://user@github.com/acme/web/pull/12',
    'https://user:word@github.com/acme/web/pull/12',
    'https://:word@github.com/acme/web/pull/12',
    'https://github.com:8443/acme/web/pull/12',
    'https://github.com./acme/web/pull/12',
    'https://www.github.com/acme/web/pull/12',
    'https://api.github.com/acme/web/pull/12',
    'https://github.example/acme/web/pull/12',
    // A Cyrillic letter in the host.
    'https://g\u0456thub.com/acme/web/pull/12',
    'https://github.com/acme/web/issues/12',
    'https://github.com/acme/web/pull/abc',
    'https://github.com/acme/web/pull/0',
    'https://github.com/acme/web/pull/-1',
    'https://github.com/acme/web/pull/1e3',
    'https://github.com/acme/web/pull/1234567890',
    'https://github.com/acme/web/pull/12/merge',
    'https://github.com/acme/web/pull/12abc',
    'https://github.com/acme/web%2F..%2Fother/pull/12',
    'https://github.com/x/acme/web/pull/12',
    'https://github.com/web/pull/12',
    'https://github.com/acme/web/pull',
    'javascript:alert(1)',
    'acme/web#12',
    '12',
    '',
    `https://github.com/${'a/'.repeat(2500)}pull/12`,
  ])('refuses %s', (url) => {
    expect(parsePullRequestUrl(url)).toBeNull();
  });
});

describe('isSameRepository', () => {
  it('ignores the case and nothing else', () => {
    expect(isSameRepository('Acme/Web', 'acme/web')).toBe(true);
    expect(isSameRepository('acme/web', 'acme/web2')).toBe(false);
  });
});
