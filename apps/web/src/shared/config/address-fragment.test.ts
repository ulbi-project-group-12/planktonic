import { beforeEach, describe, expect, it, vi } from 'vitest';
import { keepAddressFragment, takeAddressFragment } from './address-fragment';
import { readPendingInvite } from './pending-invite';
import { routes } from './routes';

const at = (address: string) => {
  const { pathname, search, hash } = new URL(address, 'http://app.test');
  return { pathname, search, hash };
};
const historyWith = (state: unknown) => ({ replaceState: vi.fn(), state });

describe('the fragment of a one-time link', () => {
  beforeEach(() => {
    localStorage.clear();
    // Nothing is left from the test before.
    for (const page of ['/login/link', '/reset-password']) takeAddressFragment(at(page));
  });

  it.each([
    routes.emailLinkLanding(),
    routes.githubCallback(),
    routes.linkedAccountsSettings(),
    routes.resetPassword(),
    routes.verifyEmail(),
  ])('%s: leaves the address before the router starts and is given to the page once', (page) => {
    const history = historyWith({ router: 'entry' });
    keepAddressFragment(at(`${page}?next=%2Fa#value=1`), history);

    // The entry's state is the router's: a reload restores the page from it.
    expect(history.replaceState).toHaveBeenCalledExactlyOnceWith(
      { router: 'entry' },
      '',
      `${page}?next=%2Fa`,
    );
    expect(takeAddressFragment(at(page))).toBe('value=1');
    expect(takeAddressFragment(at(page))).toBe('');
  });

  it('moves an invitation into its storage', () => {
    const history = historyWith(null);
    keepAddressFragment(at('/invite#invite-token-0123456789abcdef'), history);
    expect(history.replaceState).toHaveBeenCalledExactlyOnceWith(null, '', '/invite');
    expect(readPendingInvite()).toBe('invite-token-0123456789abcdef');
  });

  it.each(['/workspaces/team#m2', '/login/two-factor/recovery/cancel#token', '/reset-password'])(
    'leaves %s as it is',
    (address) => {
      const history = historyWith(null);
      keepAddressFragment(at(address), history);
      expect(history.replaceState).not.toHaveBeenCalled();
    },
  );

  it('is not given to another page', () => {
    keepAddressFragment(at('/reset-password#first'), historyWith(null));
    expect(takeAddressFragment(at('/login/link'))).toBe('');
    expect(takeAddressFragment(at('/reset-password'))).toBe('first');
  });

  it('gives way to a newer link opened in the same tab', () => {
    keepAddressFragment(at('/reset-password#first'), historyWith(null));
    const history = historyWith(null);
    expect(takeAddressFragment(at('/reset-password#second'), history)).toBe('second');
    expect(history.replaceState).toHaveBeenCalledExactlyOnceWith(null, '', '/reset-password');
    expect(takeAddressFragment(at('/reset-password'))).toBe('');
  });
});
