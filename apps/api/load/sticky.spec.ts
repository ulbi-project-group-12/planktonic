import { describe, expect, it } from 'vitest';
import { cookieValue, loadUserEmail } from './sticky.js';

describe('cookieValue', () => {
  it('finds the named cookie among Set-Cookie headers', () => {
    expect(
      cookieValue(['other=1; Path=/', 'io_srv=abc123; Path=/; HttpOnly; SameSite=Lax'], 'io_srv'),
    ).toBe('abc123');
  });

  it('returns null when the cookie is missing or empty', () => {
    expect(cookieValue(['other=1'], 'io_srv')).toBeNull();
    expect(cookieValue(['io_srv=; Max-Age=0'], 'io_srv')).toBeNull();
    expect(cookieValue([], 'io_srv')).toBeNull();
  });

  it('does not match a cookie whose name only starts the same', () => {
    expect(cookieValue(['io_srv_old=x'], 'io_srv')).toBeNull();
  });
});

describe('loadUserEmail', () => {
  it('matches the seed names', () => {
    expect(loadUserEmail(1)).toBe('load-01@users.invalid');
    expect(loadUserEmail(50)).toBe('load-50@users.invalid');
    expect(loadUserEmail(100)).toBe('load-100@users.invalid');
  });
});
