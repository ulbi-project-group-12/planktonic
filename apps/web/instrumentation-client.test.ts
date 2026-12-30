import { afterEach, expect, it, vi } from 'vitest';
import { takeLinkFragment } from '@/_pages/account/linked-accounts/model/link-fragment';
import { takeLinkToken } from '@/_pages/auth/email-link/model/link-token';
import { takeLandingFragment } from '@/_pages/auth/github/model/landing-fragment';
import { takeResetToken } from '@/_pages/auth/reset-password/model/reset-token';
import { takeVerificationToken } from '@/_pages/verify-email/model/verification-token';
import { onRepeatedLink, takeAddressFragment } from '@/shared/config';
import { keepAddressFragment } from '@/shared/config/address-fragment';

const init = vi.hoisted(() => vi.fn());
vi.mock('@sentry/nextjs', () => ({ init }));

afterEach(() => {
  document.head.innerHTML = '';
  window.history.replaceState(null, '', '/');
});

// Next runs this file before it creates its router, which remembers the address it finds (UL-932).
it('takes the fragment of a one-time link out of the address, before the error reporting', async () => {
  window.history.replaceState(null, '', '/reset-password#token');
  const meta = document.createElement('meta');
  meta.name = 'sentry-config';
  meta.content = JSON.stringify({ dsn: 'https://key@errors.invalid/1', environment: 'test' });
  document.head.append(meta);
  let addressAtInit: string | undefined;
  init.mockImplementation(() => {
    addressAtInit = window.location.href;
  });

  await import('./instrumentation-client');

  expect(addressAtInit).toMatch(/\/reset-password$/);
  expect(takeAddressFragment(window.location)).toBe('token');
});

// The only thing that tells of a press of such a link: nothing else on the page changes (UL-1080).
it('tells of a link to the message whose address is open', async () => {
  window.history.replaceState(null, '', '/workspaces/team/channels/c1?message=m1');
  const listener = vi.fn();
  const stop = onRepeatedLink(listener);
  const { onRouterTransitionStart } = await import('./instrumentation-client');
  onRouterTransitionStart('/workspaces/team/channels/c1?message=m1', 'push');
  await Promise.resolve();
  stop();
  expect(listener).toHaveBeenCalledOnce();
});

const TOKEN = 't'.repeat(43);

it.each([
  ['/login/link', TOKEN, takeLinkToken, TOKEN],
  ['/verify-email', TOKEN, takeVerificationToken, TOKEN],
  ['/reset-password', TOKEN, takeResetToken, TOKEN],
  ['/login/github', `ticket=${TOKEN}`, takeLandingFragment, { kind: 'ticket', ticket: TOKEN }],
  [
    '/settings/linked-accounts',
    `ticket=${TOKEN}&login=octocat`,
    takeLinkFragment,
    { kind: 'ticket', ticket: TOKEN, login: 'octocat' },
  ],
])('%s still gets what its link brought', (page, fragment, take, expected) => {
  window.history.replaceState(null, '', `${page}#${fragment}`);
  keepAddressFragment(window.location, window.history);

  expect(window.location.hash).toBe('');
  expect(take(window.location, window.history)).toEqual(expected);
});
