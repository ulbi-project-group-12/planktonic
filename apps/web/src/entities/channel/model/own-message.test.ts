import { describe, expect, it } from 'vitest';
import { isOwnForUnread } from './own-message';

const ME = '019a8f00-0000-7000-8000-00000000000a';
const PEER = '019a8f00-0000-7000-8000-00000000000b';
const pullRequest = {
  number: 12,
  title: 'Add the launch checklist',
  url: 'https://github.com/acme/web/pull/12',
  authorLogin: 'octocat',
  state: 'OPEN' as const,
  ciState: null,
  reviewState: null,
  reviewRequested: 0,
};

describe('isOwnForUnread (UL-1044)', () => {
  it.each([
    ['my message', { authorId: ME }, true],
    ['my message, the id in another letter case', { authorId: ME.toUpperCase() }, true],
    ["a teammate's message", { authorId: PEER }, false],
    ['a pull request message signed by me', { authorId: ME, pullRequest }, false],
    ['a pull request message signed by a teammate', { authorId: PEER, pullRequest }, false],
    // UL-1137: deleted, a former notification channel or no repository: the mark alone tells.
    ['a marked one without its pull request', { authorId: ME, isPullRequest: true }, false],
    ['a marked one with it', { authorId: ME, isPullRequest: true, pullRequest }, false],
    [
      'my message from a server that sends the mark as false',
      { authorId: ME, isPullRequest: false },
      true,
    ],
  ])('%s', (_, message, own) => {
    expect(isOwnForUnread(message, ME)).toBe(own);
  });
});
