import { describe, expect, it, vi } from 'vitest';
import { PASSWORD_RESET_TOKEN_PATTERN } from '@app/contracts';
import { takeResetToken } from './reset-token';

const VALID_TOKEN = 'a'.repeat(43);

function locationWithHash(hash: string) {
  return { hash, pathname: '/reset-password', search: '' };
}

describe('takeResetToken', () => {
  it('captures the matching token and strips the fragment from the address bar', () => {
    const replaceState = vi.fn();
    const token = takeResetToken(locationWithHash(`#${VALID_TOKEN}`), { replaceState });
    expect(token).toMatch(PASSWORD_RESET_TOKEN_PATTERN);
    expect(token).toBe(VALID_TOKEN);
    expect(replaceState).toHaveBeenCalledWith(null, '', '/reset-password');
  });

  it('returns undefined when the fragment is missing', () => {
    const replaceState = vi.fn();
    expect(takeResetToken(locationWithHash(''), { replaceState })).toBeUndefined();
    expect(replaceState).not.toHaveBeenCalled();
  });

  it('returns undefined when the fragment does not match the token shape', () => {
    const replaceState = vi.fn();
    expect(takeResetToken(locationWithHash('#not-a-token'), { replaceState })).toBeUndefined();
    expect(replaceState).toHaveBeenCalledWith(null, '', '/reset-password');
  });
});
