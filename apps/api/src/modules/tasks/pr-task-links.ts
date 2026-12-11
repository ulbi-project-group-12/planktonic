// Which tasks a pull request names, and which of them it may move (UL-324, STACK §8 «Linking»).
// A pure function over the PR's text and flags: no Prisma, Nest or network, so the rule set that
// decides "only links" versus "drives transitions" lives in one place with a table of tests. The
// webhook handler (UL-325) derives the flags from the `pull_request` payload, looks the numbers up
// in the project and writes `TaskPullRequest { source, drives }`.

/** Where the key was found, strongest first. `MANUAL` links are made by people, never parsed. */
export type PullRequestLinkSource = 'BODY_CLOSES' | 'TITLE' | 'BRANCH' | 'BODY';

const SOURCE_STRENGTH: Record<PullRequestLinkSource, number> = {
  BODY_CLOSES: 4,
  TITLE: 3,
  BRANCH: 2,
  BODY: 1,
};

export interface PullRequestLinkInput {
  /** The key of the project the repository is connected to (`WEB`); other prefixes are ignored. */
  projectKey: string;
  title: string;
  /** `head.ref` without `refs/heads/`. */
  branch: string;
  /** The PR description; GitHub sends `null` when it is empty. */
  body: string | null;
  /** Made by GitHub's Revert button: see `isRevertPullRequest`. */
  isRevert: boolean;
  /** `head.repo` is not `base.repo` (or `head.repo` is gone). */
  isFork: boolean;
  /** The PR author is a bot (`user.type === 'Bot'`). */
  isBot: boolean;
}

export interface PullRequestTaskLink {
  /** The canonical task key, `WEB-12`, even when the branch spelled it `web-12`. */
  key: string;
  /** The project-local task number, `12`: what the task lookup needs. */
  number: number;
  source: PullRequestLinkSource;
  /** Whether this PR may move the task (open → REVIEW, merge → DONE) or only shows up on it. */
  drives: boolean;
}

/** `tasks.number` is a Postgres `integer`: a larger number cannot be a task. */
const MAX_TASK_NUMBER = 2_147_483_647;

// A key is a prefix, a dash and a number, with no letter or digit glued to either end: that keeps
// `xWEB-12` and `WEB-12x` out and tells `WEB-12` from `WEB-123`. Lookarounds instead of `\b`, so
// `_` separates like `-` and `/` do (`fix/web-12_login`). The prefix is checked against the
// project key after the match, so `MYWEB-12` is a whole other key rather than a `WEB-12`.
const KEY = String.raw`(?<![A-Za-z0-9])([A-Za-z][A-Za-z0-9]*)-(\d+)(?![A-Za-z0-9])`;

// GitHub's closing keywords, any case, with an optional colon: they reach only the key right after
// them (`closes WEB-1, WEB-2` closes only WEB-1, as on GitHub).
// https://docs.github.com/en/issues/tracking-your-work-with-issues/using-issues/linking-a-pull-request-to-an-issue
const CLOSING_KEYWORD = String.raw`(?<![A-Za-z0-9])(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?\s+`;

function taskNumber(digits: string): number | null {
  if (!/^[1-9]\d*$/.test(digits)) return null;
  const value = Number(digits);
  return value <= MAX_TASK_NUMBER ? value : null;
}

/** Task numbers of `projectKey` in `text`. Only `BRANCH` reads the prefix case-insensitively. */
function findNumbers(
  text: string,
  pattern: string,
  flags: string,
  projectKey: string,
  ignoreCase: boolean,
): number[] {
  const numbers: number[] = [];
  for (const match of text.matchAll(new RegExp(pattern, `g${flags}`))) {
    const [, prefix = '', digits = ''] = match;
    const samePrefix = ignoreCase ? prefix.toUpperCase() === projectKey : prefix === projectKey;
    const value = samePrefix ? taskNumber(digits) : null;
    if (value !== null) numbers.push(value);
  }
  return numbers;
}

/**
 * The tasks of `projectKey` a pull request names, one link per key, sorted by task number.
 *
 * - A key in the title (`TITLE`) or branch (`BRANCH`) drives; in the branch it may be lower case.
 * - In the body it drives only right after a closing keyword (`BODY_CLOSES`); else it links (`BODY`).
 * - Revert, fork and bot PRs only link, whatever the source.
 * - Keys of other projects are ignored.
 * - A key found in several places keeps the strongest source: BODY_CLOSES > TITLE > BRANCH > BODY.
 */
export function parsePullRequestTaskLinks(input: PullRequestLinkInput): PullRequestTaskLink[] {
  const { projectKey, title, branch, body } = input;
  const mayDrive = !input.isRevert && !input.isFork && !input.isBot;
  const found = new Map<number, PullRequestLinkSource>();
  const add = (numbers: number[], source: PullRequestLinkSource): void => {
    for (const value of numbers) {
      const known = found.get(value);
      if (known === undefined || SOURCE_STRENGTH[source] > SOURCE_STRENGTH[known]) {
        found.set(value, source);
      }
    }
  };

  add(findNumbers(title, KEY, '', projectKey, false), 'TITLE');
  add(findNumbers(branch, KEY, '', projectKey, true), 'BRANCH');
  if (body !== null) {
    add(findNumbers(body, KEY, '', projectKey, false), 'BODY');
    // `i` serves the keyword; the key itself must still be upper case (checked after the match).
    add(findNumbers(body, CLOSING_KEYWORD + KEY, 'i', projectKey, false), 'BODY_CLOSES');
  }

  return [...found]
    .sort(([a], [b]) => a - b)
    .map(([value, source]) => ({
      key: `${projectKey}-${String(value)}`,
      number: value,
      source,
      drives: mayDrive && source !== 'BODY',
    }));
}

/**
 * Whether GitHub's Revert button made this PR: it titles it `Revert "<original title>"` and names
 * the branch `revert-<original number>-<original branch>`. Neither format is documented, so either
 * one is enough.
 * https://docs.github.com/en/pull-requests/collaborating-with-pull-requests/incorporating-changes-from-a-pull-request/reverting-a-pull-request
 */
export function isRevertPullRequest(pr: { title: string; branch: string }): boolean {
  return pr.title.startsWith('Revert "') || /^revert-\d+-/.test(pr.branch);
}
