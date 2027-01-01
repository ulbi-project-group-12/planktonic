import { describe, expect, it } from 'vitest';
import { parseTwoFactorKeyRing } from '../../core/config/env.js';
import { keyTail, openProviderKey, sealProviderKey } from './ai-key-secrets.js';

const key = (fill: string) => Buffer.from(fill.repeat(32)).toString('base64');
const ring = (value: string) => parseTwoFactorKeyRing(value)!;
const V1 = ring(`v1:${key('a')}`);
const ROTATED = ring(`v2:${key('b')},v1:${key('a')}`);
const owner = {
  workspaceId: '00000000-0000-7000-8000-000000000001',
  baseUrl: 'https://api.example.com/v1',
};
const API_KEY = 'unit-provider-key-0123456789';

describe('sealProviderKey', () => {
  it('opens what it sealed and never makes the same text twice', () => {
    const sealed = sealProviderKey(API_KEY, owner, V1);
    expect(openProviderKey(sealed, owner, V1)).toBe(API_KEY);
    expect(sealed).not.toContain(API_KEY);
    expect(sealed).not.toContain(Buffer.from(API_KEY).toString('base64'));
    expect(sealProviderKey(API_KEY, owner, V1)).not.toBe(sealed);
  });

  it('seals with the first key of the ring and opens with an older one', () => {
    const sealed = sealProviderKey(API_KEY, owner, ROTATED);
    expect(openProviderKey(sealed, owner, ring(`v2:${key('b')}`))).toBe(API_KEY);
    expect(openProviderKey(sealProviderKey(API_KEY, owner, V1), owner, ROTATED)).toBe(API_KEY);
  });
});

describe('openProviderKey', () => {
  const sealed = sealProviderKey(API_KEY, owner, V1);
  const [iv, tag, data] = sealed.slice(3).split('.') as [string, string, string];

  it.each([
    ['another workspace', { ...owner, workspaceId: '00000000-0000-7000-8000-000000000002' }],
    ['another address', { ...owner, baseUrl: 'https://elsewhere.example.com/v1' }],
  ])('does not open for %s', (_name, other) => {
    expect(openProviderKey(sealed, other, V1)).toBeNull();
  });

  it.each([
    ['no ring', null],
    ['a ring without the version', ring(`v2:${key('a')}`)],
    ['another key under the same version', ring(`v1:${key('c')}`)],
  ])('does not open with %s', (_name, other) => {
    expect(openProviderKey(sealed, owner, other)).toBeNull();
  });

  it.each([
    ['an empty text', ''],
    ['no version', `${iv}.${tag}.${data}`],
    ['a missing part', `v1:${iv}.${tag}`],
    ['a part too many', `${sealed}.AAAA`],
    ['a short tag', `v1:${iv}.${tag.slice(0, 8)}.${data}`],
    ['changed data', `v1:${iv}.${tag}.${Buffer.from('other').toString('base64')}`],
  ])('does not open %s', (_name, damaged) => {
    expect(openProviderKey(damaged, owner, V1)).toBeNull();
  });
});

it('keyTail shows the end of a long key only', () => {
  expect(keyTail('0123456789ab')).toBe('89ab');
  expect(keyTail('0123456789a')).toBeNull();
});
