import type { ChannelType } from '@app/contracts';
import { describe, expect, it } from 'vitest';
import { forwardUnavailable } from './forward-targets';

const at = (
  type: ChannelType,
  projectKey: string | null = type === 'DM' || type === 'GROUP' ? null : 'WEB',
) => ({
  type,
  projectKey,
});

describe('forwardUnavailable (UL-200)', () => {
  it('keeps a public message inside its own project', () => {
    expect(forwardUnavailable(at('PUBLIC', 'WEB'), at('PUBLIC', 'API'))).toBe('otherProject');
    expect(forwardUnavailable(at('PUBLIC', 'WEB'), at('PRIVATE', 'API'))).toBeUndefined();
  });

  it('keeps a closed message out of public channels only', () => {
    expect(forwardUnavailable(at('PRIVATE'), at('PUBLIC'))).toBe('closedToPublic');
    expect(forwardUnavailable(at('DM'), at('PUBLIC'))).toBe('closedToPublic');
    expect(forwardUnavailable(at('GROUP'), at('PUBLIC'))).toBe('closedToPublic');
    expect(forwardUnavailable(at('PRIVATE'), at('PRIVATE'))).toBeUndefined();
    expect(forwardUnavailable(at('PRIVATE'), at('DM'))).toBeUndefined();
    expect(forwardUnavailable(at('PUBLIC'), at('PUBLIC'))).toBeUndefined();
    expect(forwardUnavailable(at('PUBLIC'), at('GROUP'))).toBeUndefined();
  });
});
