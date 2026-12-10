import { describe, expect, it } from 'vitest';
import { forwardUnavailable } from './forward-targets';

describe('forwardUnavailable (UL-200)', () => {
  it('keeps a closed message out of public channels only', () => {
    expect(forwardUnavailable('PRIVATE', 'PUBLIC')).toBe('closedToPublic');
    expect(forwardUnavailable('DM', 'PUBLIC')).toBe('closedToPublic');
    expect(forwardUnavailable('GROUP', 'PUBLIC')).toBe('closedToPublic');
    expect(forwardUnavailable('PRIVATE', 'PRIVATE')).toBeUndefined();
    expect(forwardUnavailable('PRIVATE', 'DM')).toBeUndefined();
    expect(forwardUnavailable('PUBLIC', 'PUBLIC')).toBeUndefined();
    expect(forwardUnavailable('PUBLIC', 'GROUP')).toBeUndefined();
  });
});
