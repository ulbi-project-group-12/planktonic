import { describe, expect, it } from 'vitest';
import { inAppPath } from './in-app-path';

describe('inAppPath', () => {
  it.each([
    '/',
    '/workspaces/team/channels/1?message=2&thread=3#x',
    '/workspaces/team?next=//evil.example',
  ])('keeps %s', (path) => {
    expect(inAppPath(path)).toBe(path);
  });

  it.each([
    undefined,
    null,
    '',
    'workspaces',
    '#x',
    'https://evil.example',
    'javascript:alert(1)',
    '//evil.example',
    '/\\evil.example',
    '/\t/evil.example',
    '/\n/evil.example',
    '/\r\\evil.example',
    '/a/..//evil.example',
    '/%2e%2e//evil.example',
    ' //evil.example',
  ])('refuses %j', (value) => {
    expect(inAppPath(value)).toBeUndefined();
  });

  it('returns the address without the characters a browser drops or reads as a slash', () => {
    expect(inAppPath('/a\t\\b\n')).toBe('/a/b');
  });
});
