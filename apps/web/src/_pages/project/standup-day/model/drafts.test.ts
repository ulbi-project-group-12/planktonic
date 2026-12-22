import { http, HttpResponse } from 'msw';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { apiFetch, refreshAccessToken, sessionStore, signIn, signOut } from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import { leaveFromAnotherTab, startTestSession } from '@/shared/lib/testing';
import {
  finishSend,
  getAnswerDraft,
  getSentAnswer,
  isSending,
  resetAnswerDrafts,
  setAnswerDraft,
  startSending,
  storedBySend,
} from './drafts';

/** A token shaped like the api's; `n` tells two tokens of one user apart. */
const tokenOf = (user: string, n = 0) =>
  `header.${btoa(JSON.stringify({ sub: user, sid: `session-of-${user}`, n }))}.signature`;

const refreshWith = (accessToken: string) => {
  server.use(http.post('*/api/auth/refresh', () => HttpResponse.json({ accessToken })));
};

const draft = { texts: { q: 'mine' }, base: null, baseTexts: {} };

beforeEach(() => {
  startTestSession();
  sessionStore.setState({ accessToken: tokenOf('ada') });
  finishSend('run', { run: {} as never, answer: {} as never }, draft);
  startSending('run');
});

afterEach(() => {
  resetAnswerDrafts();
  vi.unstubAllGlobals();
});

it.each<[string, () => Promise<unknown>]>([
  ['a sign-out here', signOut],
  ['a sign-out in another tab', leaveFromAnotherTab],
  [
    'an expired session',
    async () => {
      server.use(
        http.get('*/api/resource', () => new HttpResponse(null, { status: 401 })),
        http.post('*/api/auth/refresh', () => new HttpResponse(null, { status: 401 })),
      );
      await expect(apiFetch('/api/resource')).rejects.toThrow();
    },
  ],
  [
    'a sign-in over the session',
    () => signIn({ email: 'bob@example.com', password: 'password-123' }),
  ],
  [
    'another account signed in from a neighbour tab',
    async () => {
      const replace = vi.fn();
      vi.stubGlobal('location', { href: window.location.href, replace });
      refreshWith(tokenOf('bob'));
      await refreshAccessToken();
      expect(replace).toHaveBeenCalled();
    },
  ],
])('forgets the drafts, the sent answers and the sends on their way after %s', async (_, end) => {
  await end();

  expect(getAnswerDraft('run')).toBeUndefined();
  expect(getSentAnswer('run')).toBeUndefined();
  expect(isSending('run')).toBe(false);
});

it('keeps them through an ordinary token refresh', async () => {
  refreshWith(tokenOf('ada', 1));

  await expect(refreshAccessToken()).resolves.toBe('refreshed');

  expect(sessionStore.getState().accessToken).toBe(tokenOf('ada', 1));
  expect(getAnswerDraft('run')).toEqual(draft);
  expect(getSentAnswer('run')).toBeDefined();
  expect(isSending('run')).toBe(true);
});

it('empties the drafts of one session only once', async () => {
  await leaveFromAnotherTab({ nextUserSignsIn: true });
  setAnswerDraft('run', draft);
  refreshWith('bob-second-token');

  await expect(refreshAccessToken()).resolves.toBe('refreshed');

  expect(getAnswerDraft('run')).toEqual(draft);
});

it.each([
  ['a first answer', null, 'a', 1, true],
  ['a first answer rewritten since', null, 'a', 2, false],
  ['a rewrite', 1, 'a', 2, true],
  ['the same text sent again', 1, 'a', 1, true],
  ['a rewrite after somebody else’s', 1, 'a', 3, false],
  ['another message', 1, 'b', 1, false],
])('tells whether the send stored %s', (_name, baseVersion, messageId, version, own) => {
  const base = baseVersion === null ? null : { messageId: 'a', version: baseVersion };
  expect(storedBySend(base, { messageId, version })).toBe(own);
});
