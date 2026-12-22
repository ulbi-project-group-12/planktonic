import { beforeEach, describe, expect, it, vi } from 'vitest';

const SLUG = 'team';
const FIRST = '019a8f00-0000-7000-8000-000000000001';
const SECOND = '019a8f00-0000-7000-8000-000000000002';

/** A token shaped like the api's; `n` tells two tokens of one session apart. */
const tokenOf = (user: string, sid: string, n = 0) =>
  `header.${btoa(JSON.stringify({ sub: user, sid, n }))}.signature`;

/** A page load that reaches the panel: its modules start anew, the tab's storage stays. */
async function loadPanel(accessToken: string) {
  vi.resetModules();
  const { sessionStore } = await import('@/shared/api');
  sessionStore.setState({ accessToken, restoreStatus: 'done' });
  await import('./ask-drafts');
  return { sessionStore, ...(await import('./stored-request')) };
}

beforeEach(() => {
  window.sessionStorage.clear();
});

describe('the session the stored questions belong to', () => {
  it('keeps them through a reload, also after a refresh into another session', async () => {
    const page = await loadPanel(tokenOf('ada', 'one'));
    page.storeRequestId(SLUG, FIRST);
    page.sessionStore.setState({ accessToken: tokenOf('ada', 'one', 1) });
    page.sessionStore.setState({ accessToken: tokenOf('ada', 'two') });
    expect(page.readStoredRequestId(SLUG)).toBe(FIRST);

    const reloaded = await loadPanel(tokenOf('ada', 'two'));
    expect(reloaded.readStoredRequestId(SLUG)).toBe(FIRST);
  });

  // The session ended on a page without the panel, so nothing cleared the ids then.
  it.each([
    ['another account', tokenOf('bob', 'two')],
    ['the same account signed in again', tokenOf('ada', 'two')],
  ])('drops them for %s', async (_who, next) => {
    const page = await loadPanel(tokenOf('ada', 'one'));
    page.storeRequestId(SLUG, FIRST);
    page.setStoredRequestAside(SLUG);
    page.storeRequestId(SLUG, SECOND);

    const later = await loadPanel(next);
    expect(later.readStoredRequestId(SLUG)).toBeNull();
    expect(later.countEarlierRequests(SLUG)).toBe(0);
  });

  it('drops them at the end of a session while the panel is loaded', async () => {
    const page = await loadPanel(tokenOf('ada', 'one'));
    page.storeRequestId(SLUG, FIRST);
    page.sessionStore.setState({ accessToken: undefined });
    expect(page.readStoredRequestId(SLUG)).toBeNull();
    page.sessionStore.setState({ accessToken: tokenOf('bob', 'two') });
    page.storeRequestId(SLUG, SECOND);
    expect((await loadPanel(tokenOf('bob', 'two'))).readStoredRequestId(SLUG)).toBe(SECOND);
  });
});

it('prefers what storage refused to the older value in it, until a write succeeds', async () => {
  const page = await loadPanel(tokenOf('ada', 'one'));
  page.storeRequestId(SLUG, FIRST);
  page.setStoredRequestAside(SLUG);
  page.storeRequestId(SLUG, SECOND);

  const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new DOMException('full', 'QuotaExceededError');
  });
  page.setStoredRequestAside(SLUG);
  expect(page.countEarlierRequests(SLUG)).toBe(2);
  setItem.mockRestore();

  page.returnToEarlierRequest(SLUG);
  expect(page.readStoredRequestId(SLUG)).toBe(FIRST);
  page.returnToEarlierRequest(SLUG);
  expect(page.readStoredRequestId(SLUG)).toBe(SECOND);
  expect(page.countEarlierRequests(SLUG)).toBe(0);
});
