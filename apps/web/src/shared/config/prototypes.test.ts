import { describe, expect, it } from 'vitest';
import { isPrototypesEnabled } from './prototypes';

describe('isPrototypesEnabled', () => {
  it('is off in a built app unless the flag turns it on', () => {
    expect(isPrototypesEnabled(undefined, 'production')).toBe(false);
    expect(isPrototypesEnabled('', 'production')).toBe(false);
    expect(isPrototypesEnabled('true', 'production')).toBe(true);
    expect(isPrototypesEnabled('1', 'production')).toBe(true);
    expect(isPrototypesEnabled(' TRUE ', 'production')).toBe(true);
  });

  it('is on under next dev unless the flag turns it off', () => {
    expect(isPrototypesEnabled(undefined, 'development')).toBe(true);
    expect(isPrototypesEnabled('', 'development')).toBe(true);
    expect(isPrototypesEnabled('false', 'development')).toBe(false);
    expect(isPrototypesEnabled('0', 'development')).toBe(false);
  });

  it('treats any other value as off', () => {
    for (const value of ['yes', 'on', 'enabled', 'ture']) {
      expect(isPrototypesEnabled(value, 'development')).toBe(false);
      expect(isPrototypesEnabled(value, 'production')).toBe(false);
    }
    expect(isPrototypesEnabled(undefined, 'test')).toBe(false);
    expect(isPrototypesEnabled(undefined, undefined)).toBe(false);
  });
});
