import { describe, expect, it } from 'vitest';
import { safeNextPath } from './next-path.js';

describe('safeNextPath', () => {
  it.each([
    ['/invite/abc', '/invite/abc'],
    ['/workspaces/a?tab=1#m', '/workspaces/a?tab=1#m'],
    ['/workspaces/a/../b', '/workspaces/b'],
  ])('keeps the in-app path %s', (value, expected) => {
    expect(safeNextPath(value)).toBe(expected);
  });

  it.each([
    undefined,
    '',
    '//evil.example',
    '/\\evil.example',
    '/\t/evil.example',
    'https://evil.example/x',
    'invite/abc',
    '/a/..//evil.example',
    '/login',
    '/login/link',
  ])('drops %j', (value) => {
    expect(safeNextPath(value)).toBeNull();
  });
});
