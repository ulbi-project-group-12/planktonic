// UL-330, UL-331: what a pull request looks like in the messenger, whatever its title holds.
import { MENTION_PATTERN, type PullRequestSummary } from '@app/contracts';
import { describe, expect, it } from 'vitest';
import { messagePlainText } from '../../messages/message-plain-text.js';
import {
  pullRequestMessageBody,
  pullRequestSummary,
  type PullRequestSummaryRow,
} from './pull-request-message.js';

const row: PullRequestSummaryRow = {
  number: 12,
  title: 'Fix the login',
  url: 'https://github.com/acme/web.app/pull/12',
  authorLogin: 'octocat',
  state: 'OPEN',
  draft: false,
  ciState: null,
  reviewState: null,
  _count: { reviewRequests: 2 },
};
const body = (over: Partial<PullRequestSummaryRow> = {}) =>
  pullRequestMessageBody(pullRequestSummary({ ...row, ...over }));

describe('the state of a pull request', () => {
  it('calls an open one that is not ready a draft, and no other', () => {
    expect(pullRequestSummary(row)).toMatchObject({ state: 'OPEN', reviewRequested: 2 });
    expect(pullRequestSummary({ ...row, draft: true }).state).toBe('DRAFT');
    expect(pullRequestSummary({ ...row, draft: true, state: 'CLOSED' }).state).toBe('CLOSED');
  });
});

describe('the message about a pull request', () => {
  it('has the number with the link, the title and the author', () => {
    expect(body()).toBe(
      '[PR #12](https://github.com/acme/web.app/pull/12) Fix the login · octocat · Open · ' +
        'Review requested: 2',
    );
    expect(messagePlainText(body())).toBe(
      'PR #12 Fix the login · octocat · Open · Review requested: 2',
    );
  });

  it.each<[string, Partial<PullRequestSummaryRow>]>([
    ['Open', {}],
    ['Draft', { draft: true }],
    ['Closed', { state: 'CLOSED' }],
    ['Merged', { state: 'MERGED' }],
    ['Open · Checks passed', { ciState: 'SUCCESS' }],
    ['Open · Checks failed', { ciState: 'FAILURE' }],
    ['Open · Checks inconclusive', { ciState: 'NEUTRAL' }],
    ['Open · Approved', { reviewState: 'APPROVED' }],
    ['Open · Changes requested', { reviewState: 'CHANGES_REQUESTED' }],
    ['Open · Review requested: 1', { _count: { reviewRequests: 1 } }],
    [
      'Merged · Checks failed · Approved · Review requested: 3',
      {
        state: 'MERGED',
        ciState: 'FAILURE',
        reviewState: 'APPROVED',
        _count: { reviewRequests: 3 },
      },
    ],
  ])('says %s', (words, over) => {
    const text = body({ _count: { reviewRequests: 0 }, ...over });
    expect(text.split(' octocat · ')[1]).toBe(words);
    // The words are the same without the markup.
    expect(messagePlainText(text)).toMatch(new RegExp(`octocat · ${words}$`));
  });

  it('changes with everything the pull request object says, or clients would not hear of it', () => {
    const changes: Record<keyof PullRequestSummary, Partial<PullRequestSummaryRow>> = {
      number: { number: 13 },
      title: { title: 'Other' },
      url: { url: 'https://github.com/acme/renamed/pull/12' },
      authorLogin: { authorLogin: 'hubot' },
      state: { state: 'MERGED' },
      ciState: { ciState: 'SUCCESS' },
      reviewState: { reviewState: 'APPROVED' },
      reviewRequested: { _count: { reviewRequests: 1 } },
    };
    expect(Object.keys(changes).sort()).toEqual(Object.keys(pullRequestSummary(row)).sort());
    const texts = Object.values(changes).map((over) => body(over));
    expect(new Set([body(), ...texts]).size).toBe(texts.length + 1);
  });

  it('leaves out an author GitHub no longer has', () => {
    expect(body({ authorLogin: null })).toMatch(/ Fix the login · Open · /);
  });

  it('keeps a title with brackets, names and code readable, also as plain text', () => {
    const title = '[WIP] WEB-7: read `Map<K, V>` & snake_case (a|b)';
    const text = body({ title, authorLogin: 'dependabot[bot]' });
    expect(text).toContain('\\[WIP\\] WEB-7: read `Map<K, V>` \\& snake\\_case (a|b)');
    expect(messagePlainText(text)).toBe(
      'PR #12 [WIP] WEB-7: read Map<K, V> & snake_case (a b) · dependabot[bot] · Open · Review requested: 2',
    );
  });

  it('gives a title no markup of its own', () => {
    expect(body({ title: '**B** ~~s~~ [a](https://evil.test) <b> ``x`' })).toContain(
      ' \\*\\*B\\*\\* \\~\\~s\\~\\~ \\[a\\](https://evil.test) \\<b\\> \\`\\`x\\` · ',
    );
  });

  it('mentions nobody, also once the escapes are read', () => {
    const id = '01936f5e-7b2a-7c3d-8e4f-5a6b7c8d9e0f';
    const text = body({ title: `<@${id}> <!here>` });
    for (const read of [text, messagePlainText(text), text.replaceAll('\\', '')]) {
      expect(read).not.toMatch(new RegExp(MENTION_PATTERN.source));
      expect(read).not.toContain('<!here>');
    }
  });

  it('gives an author no markup either', () => {
    expect(body({ authorLogin: '*a*[bot](https://evil.test)' })).toMatch(
      / · \\\*a\\\*\\\[bot\\\]\(https:\/\/evil\.test\) · Open · /,
    );
  });

  it('stays one line, in the order it is written', () => {
    expect(body({ title: 'a\n# b\u2028c\u202Ed' })).toContain(' a # b c d · ');
  });

  it('links nothing but a pull request on GitHub', () => {
    for (const url of [
      'javascript:alert(1)',
      'https://github.com/a/b/pull/1) [x](https://evil.test',
    ]) {
      expect(body({ url })).toBe('PR #12 Fix the login · octocat · Open · Review requested: 2');
    }
  });

  it('fits a message with the longest title', () => {
    const longest = body({
      title: '*'.repeat(1024),
      ciState: 'NEUTRAL',
      reviewState: 'CHANGES_REQUESTED',
    });
    expect(longest.length).toBeLessThan(4000);
  });
});
