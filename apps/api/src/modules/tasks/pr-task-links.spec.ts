import { describe, expect, it } from 'vitest';
import {
  isRevertPullRequest,
  parsePullRequestTaskLinks,
  type PullRequestLinkInput,
  type PullRequestTaskLink,
} from './pr-task-links.js';

const base: PullRequestLinkInput = {
  projectKey: 'WEB',
  title: 'Unrelated title',
  branch: 'feature/unrelated',
  body: null,
  isRevert: false,
  isFork: false,
  isBot: false,
};

const link = (
  key: string,
  source: PullRequestTaskLink['source'],
  drives: boolean,
): PullRequestTaskLink => ({ key, number: Number(key.split('-')[1]), source, drives });

// One row per rule of STACK §8 «Linking» (and the edge cases the ticket asks about).
const cases: [string, Partial<PullRequestLinkInput>, PullRequestTaskLink[]][] = [
  // Where the key is found
  ['key in the title drives', { title: 'WEB-12 Fix login' }, [link('WEB-12', 'TITLE', true)]],
  [
    'key in brackets in the title',
    { title: '[WEB-12] Fix login' },
    [link('WEB-12', 'TITLE', true)],
  ],
  ['key in the branch drives', { branch: 'feat/WEB-12-login' }, [link('WEB-12', 'BRANCH', true)]],
  ['lower-case key in the branch', { branch: 'web-12-login' }, [link('WEB-12', 'BRANCH', true)]],
  [
    'key in the branch followed by _',
    { branch: 'fix/web-12_login' },
    [link('WEB-12', 'BRANCH', true)],
  ],
  ['key in the body only links', { body: 'Context: WEB-12' }, [link('WEB-12', 'BODY', false)]],
  [
    'closes KEY in the body drives',
    { body: 'closes WEB-12' },
    [link('WEB-12', 'BODY_CLOSES', true)],
  ],
  ['Fixes: KEY with a colon', { body: 'Fixes: WEB-12' }, [link('WEB-12', 'BODY_CLOSES', true)]],
  [
    'RESOLVED KEY in upper case',
    { body: 'RESOLVED WEB-12' },
    [link('WEB-12', 'BODY_CLOSES', true)],
  ],
  [
    'closing keyword on a new line',
    { body: 'Done.\n\nClose\nWEB-12' },
    [link('WEB-12', 'BODY_CLOSES', true)],
  ],
  [
    'a word that is not a closing keyword',
    { body: 'refs WEB-12' },
    [link('WEB-12', 'BODY', false)],
  ],
  ['a keyword inside another word', { body: 'prefixes WEB-12' }, [link('WEB-12', 'BODY', false)]],
  [
    'the keyword reaches only the next key',
    { body: 'closes WEB-1, WEB-2' },
    [link('WEB-1', 'BODY_CLOSES', true), link('WEB-2', 'BODY', false)],
  ],

  // Who only links
  [
    'revert PR only links',
    { title: 'Revert "WEB-12 Fix login"', isRevert: true },
    [link('WEB-12', 'TITLE', false)],
  ],
  [
    'revert PR with closes only links',
    { body: 'closes WEB-12', isRevert: true },
    [link('WEB-12', 'BODY_CLOSES', false)],
  ],
  [
    'fork PR only links',
    { title: 'WEB-12 Fix', branch: 'web-12', isFork: true },
    [link('WEB-12', 'TITLE', false)],
  ],
  [
    'bot PR only links',
    { title: 'WEB-12 Bump deps', isBot: true },
    [link('WEB-12', 'TITLE', false)],
  ],

  // What is not a key of this project
  ['key of another project is ignored', { title: 'API-12 Fix', body: 'closes OPS-3' }, []],
  ['longer prefix is another project', { title: 'MYWEB-12 Fix' }, []],
  ['lower-case key in the title is not a key', { title: 'web-12 fix' }, []],
  ['lower-case key in the body is not a key', { body: 'closes web-12' }, []],
  ['key inside a word', { title: 'xWEB-12 and WEB-12x', body: 'aWEB-7 WEB-7b' }, []],
  ['leading zero is not a key', { title: 'WEB-012' }, []],
  ['zero is not a key', { title: 'WEB-0' }, []],
  ['number past the Int column', { title: 'WEB-2147483648' }, []],
  ['nothing anywhere', {}, []],

  // Several keys
  [
    'WEB-12 and WEB-123 stay apart',
    { title: 'WEB-12 WEB-123' },
    [link('WEB-12', 'TITLE', true), link('WEB-123', 'TITLE', true)],
  ],
  [
    'several keys across sources',
    { title: 'WEB-3', branch: 'web-1-x', body: 'see WEB-2' },
    [link('WEB-1', 'BRANCH', true), link('WEB-2', 'BODY', false), link('WEB-3', 'TITLE', true)],
  ],
  ['own key kept, foreign key dropped', { title: 'WEB-5 API-5' }, [link('WEB-5', 'TITLE', true)]],

  // One key in several sources: the strongest wins
  [
    'BODY_CLOSES beats TITLE',
    { title: 'WEB-12', body: 'fixes WEB-12' },
    [link('WEB-12', 'BODY_CLOSES', true)],
  ],
  ['TITLE beats BRANCH', { title: 'WEB-12', branch: 'web-12' }, [link('WEB-12', 'TITLE', true)]],
  ['BRANCH beats BODY', { branch: 'web-12', body: 'WEB-12' }, [link('WEB-12', 'BRANCH', true)]],
  [
    'closes beats a plain mention in one body',
    { body: 'WEB-12 … closes WEB-12' },
    [link('WEB-12', 'BODY_CLOSES', true)],
  ],
  ['the same key twice is one link', { title: 'WEB-12 WEB-12' }, [link('WEB-12', 'TITLE', true)]],
];

describe('parsePullRequestTaskLinks', () => {
  it.each(cases)('%s', (_name, input, expected) => {
    expect(parsePullRequestTaskLinks({ ...base, ...input })).toEqual(expected);
  });

  it('works for a project key with digits', () => {
    expect(
      parsePullRequestTaskLinks({ ...base, projectKey: 'A1', title: 'A1-4', branch: 'a1-5' }),
    ).toEqual([link('A1-4', 'TITLE', true), link('A1-5', 'BRANCH', true)]);
  });
});

describe('isRevertPullRequest', () => {
  it.each([
    ['GitHub revert title', 'Revert "WEB-12 Fix login"', 'feature/x', true],
    ['GitHub revert branch', 'Undo', 'revert-42-feat/web-12', true],
    ['both', 'Revert "Fix"', 'revert-42-fix', true],
    ['ordinary PR', 'WEB-12 Fix login', 'feat/web-12', false],
    ['a title that only mentions revert', 'Reverting the cache change', 'fix/cache', false],
    ['a branch that only starts with revert', 'Fix', 'revert-cache', false],
  ])('%s', (_name, title, branch, expected) => {
    expect(isRevertPullRequest({ title, branch })).toBe(expected);
  });
});
