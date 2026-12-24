import { describe, expect, it } from 'vitest';
import { SETTINGS } from '../../../core/settings/settings.registry.js';
import { parseRefreshCookie, refreshCookieValue } from './session.cookie.js';

describe('parseRefreshCookie', () => {
  it('decodes a valid cookie value', () => {
    expect(parseRefreshCookie('refresh_token=hello%2Eworld')).toBe('hello.world');
  });

  it('treats a malformed encoded value as missing', () => {
    expect(parseRefreshCookie('refresh_token=%E0%A4%A')).toBeUndefined();
  });
});

describe('refreshCookieValue', () => {
  it('lives as long as a session under the longest `session.refresh_ttl_days` (UL-874)', () => {
    const maxAge = Number(/Max-Age=(\d+)/.exec(refreshCookieValue('token', true))?.[1]);
    const cookieDays = maxAge / (24 * 60 * 60);
    const { schema } = SETTINGS['session.refresh_ttl_days'];
    expect(schema.safeParse(cookieDays).success).toBe(true);
    expect(schema.safeParse(cookieDays + 1).success).toBe(false);
  });
});
