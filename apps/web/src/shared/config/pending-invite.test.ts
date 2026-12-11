import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  captureInviteToken,
  clearPendingInvite,
  LEGACY_INVITE_LINKS_UNTIL,
  PENDING_INVITE_EVENT,
  PENDING_INVITE_KEY,
  readPendingInvite,
  savePendingInvite,
} from './pending-invite';

const TOKEN = 'invite-token-0123456789abcdefghij';
const NOW = Date.parse('2027-01-10T12:00:00Z');
const DAY = 24 * 60 * 60 * 1_000;

function at(address: string) {
  const url = new URL(address, 'https://app.example');
  return { pathname: url.pathname, search: url.search, hash: url.hash };
}

describe('pending invite storage', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('keeps a token until it is cleared', () => {
    savePendingInvite(TOKEN, NOW);
    expect(readPendingInvite(NOW)).toBe(TOKEN);
    clearPendingInvite();
    expect(readPendingInvite(NOW)).toBeUndefined();
  });

  it('forgets a token older than an invitation can live', () => {
    savePendingInvite(TOKEN, NOW);
    expect(readPendingInvite(NOW + DAY)).toBe(TOKEN);
    expect(readPendingInvite(NOW + DAY + 1)).toBeUndefined();
    expect(localStorage.getItem(PENDING_INVITE_KEY)).toBeNull();
  });

  it('ignores what is not a token, and a corrupt entry', () => {
    savePendingInvite('short', NOW);
    savePendingInvite('has spaces and is long enough', NOW);
    expect(localStorage.getItem(PENDING_INVITE_KEY)).toBeNull();
    localStorage.setItem(PENDING_INVITE_KEY, '{not json');
    expect(readPendingInvite(NOW)).toBeUndefined();
  });
});

describe('clearPendingInvite with a token', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('keeps a newer invitation another tab stored meanwhile', () => {
    const newer = 'newer-invite-token-0123456789abcdef';
    savePendingInvite(newer);
    clearPendingInvite(TOKEN);
    expect(readPendingInvite()).toBe(newer);
    clearPendingInvite(newer);
    expect(readPendingInvite()).toBeUndefined();
  });
});

describe('captureInviteToken', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('moves the token of /invite#<token> into storage and drops the fragment', () => {
    const history = { replaceState: vi.fn(), state: { router: 'entry' } };
    const captured = vi.fn();
    window.addEventListener(PENDING_INVITE_EVENT, captured);
    expect(captureInviteToken(at(`/invite#${TOKEN}`), history, NOW)).toEqual({
      legacy: false,
      fragment: true,
    });
    window.removeEventListener(PENDING_INVITE_EVENT, captured);
    // The router's state of the entry survives; only the address loses the fragment.
    expect(history.replaceState).toHaveBeenCalledExactlyOnceWith(
      { router: 'entry' },
      '',
      '/invite',
    );
    expect(readPendingInvite(NOW)).toBe(TOKEN);
    expect(captured).toHaveBeenCalledOnce();
  });

  it('lets a newly opened link replace a kept one, and a broken link drop it', () => {
    const older = 'older-invite-token-0123456789abcdef';
    savePendingInvite(older, NOW);
    captureInviteToken(at(`/invite#${TOKEN}`), undefined, NOW);
    expect(readPendingInvite(NOW)).toBe(TOKEN);

    captureInviteToken(at('/invite#cut-sho'), undefined, NOW);
    expect(readPendingInvite(NOW)).toBeUndefined();
  });

  it('drops any fragment of /invite even when it is no token', () => {
    const history = { replaceState: vi.fn(), state: { router: 'entry' } };
    captureInviteToken(at('/invite?x=1#nope'), history, NOW);
    expect(history.replaceState).toHaveBeenCalledWith({ router: 'entry' }, '', '/invite?x=1');
    expect(readPendingInvite(NOW)).toBeUndefined();
  });

  it('leaves a bare /invite and its kept token alone', () => {
    savePendingInvite(TOKEN, NOW);
    const history = { replaceState: vi.fn(), state: { router: 'entry' } };
    expect(captureInviteToken(at('/invite'), history, NOW)).toEqual({
      legacy: false,
      fragment: false,
    });
    expect(history.replaceState).not.toHaveBeenCalled();
    expect(readPendingInvite(NOW)).toBe(TOKEN);
  });

  it('stores the token of an old-format link until the format is retired', () => {
    expect(captureInviteToken(at(`/invite/${TOKEN}`), undefined, NOW)).toEqual({
      legacy: true,
      fragment: false,
    });
    expect(readPendingInvite(NOW)).toBe(TOKEN);

    // A broken old-format link opens none, not an older kept one.
    captureInviteToken(at('/invite/short'), undefined, NOW);
    expect(readPendingInvite(NOW)).toBeUndefined();

    localStorage.clear();
    const late = LEGACY_INVITE_LINKS_UNTIL;
    expect(captureInviteToken(at(`/invite/${TOKEN}`), undefined, late)).toEqual({
      legacy: true,
      fragment: false,
    });
    expect(readPendingInvite(late)).toBeUndefined();
  });
});
