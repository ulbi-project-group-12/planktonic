// UL-330: what a pull request looks like in the messenger, whatever its title holds.
import { MENTION_PATTERN } from '@app/contracts';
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
      '[PR #12](https://github.com/acme/web.app/pull/12) Fix the login · octocat',
    );
    expect(messagePlainText(body())).toBe('PR #12 Fix the login · octocat');
  });

  it('leaves out an author GitHub no longer has', () => {
    expect(body({ authorLogin: null })).toMatch(/ Fix the login$/);
  });

  it('keeps a title with brackets, names and code readable, also as plain text', () => {
    const title = '[WIP] WEB-7: read `Map<K, V>` & snake_case (a|b)';
    const text = body({ title, authorLogin: 'dependabot[bot]' });
    expect(text).toContain('\\[WIP\\] WEB-7: read `Map<K, V>` \\& snake\\_case (a|b)');
    expect(messagePlainText(text)).toBe(
      'PR #12 [WIP] WEB-7: read Map<K, V> & snake_case (a b) · dependabot[bot]',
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
      / · \\\*a\\\*\\\[bot\\\]\(https:\/\/evil\.test\)$/,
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
      expect(body({ url })).toBe('PR #12 Fix the login · octocat');
    }
  });

  it('fits a message with the longest title', () => {
    expect(body({ title: '*'.repeat(1024) }).length).toBeLessThan(4000);
  });
});
