// What a pull request looks like in the messenger (UL-330): its message as text, and its state as data.
import { MENTION_PATTERN, type PullRequestSummary } from '@app/contracts';
import type { Prisma } from '../../../generated/prisma/client.js';

/** The columns of `pullRequestSummary`. */
export const PULL_REQUEST_SUMMARY = {
  number: true,
  title: true,
  url: true,
  authorLogin: true,
  state: true,
  draft: true,
  ciState: true,
  reviewState: true,
  _count: { select: { reviewRequests: true } },
} as const satisfies Prisma.PullRequestSelect;

export type PullRequestSummaryRow = Prisma.PullRequestGetPayload<{
  select: typeof PULL_REQUEST_SUMMARY;
}>;

/** Repository data: only for those who pass `AccessService.canSeeRepo`. */
export function pullRequestSummary(row: PullRequestSummaryRow): PullRequestSummary {
  const { number, title, url, authorLogin, ciState, reviewState } = row;
  return {
    number,
    title,
    url,
    authorLogin,
    state: row.state === 'OPEN' && row.draft ? 'DRAFT' : row.state,
    ciState,
    reviewState,
    reviewRequested: row._count.reviewRequests,
  };
}

/** The address of a pull request and nothing that could end a Markdown link early. */
const GITHUB_PULL_REQUEST = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/;
/** Not `|`: one line makes no table. */
const MARKUP = /[\\`*_[\]<>&~]/g;
/** Line breaks and other controls, and the marks that reorder the text around them. */
const CONTROLS = /[\p{Cc}\p{Zl}\p{Zp}\u202A-\u202E\u2066-\u2069]+/gu;

/** `code`, which GitHub shows as code in a title; escaping it would leave slashes in `body_text`. */
const CODE = /((?<!`)`[^`]+`(?!`))/;

/**
 * Somebody else's text as plain text in Markdown; only code stays code. The mention tokens are
 * broken as well as escaped: the web looks for them after it has read the escapes.
 */
function plain(text: string): string {
  return text
    .replace(CONTROLS, ' ')
    .replace(MENTION_PATTERN, '(@$1)')
    .replaceAll('<!here>', '(@here)')
    .trim()
    .split(CODE)
    .map((part, index) => (index % 2 === 1 ? part : part.replace(MARKUP, '\\$&')))
    .join('');
}

/**
 * The message about a pull request in Markdown, one line. The title stays out of the link: a task
 * key in it then leads to the task, and brackets in it do not break the link in `body_text`.
 */
export function pullRequestMessageBody({
  number,
  title,
  url,
  authorLogin,
}: Pick<PullRequestSummary, 'number' | 'title' | 'url' | 'authorLogin'>): string {
  const name = `PR #${String(number)}`;
  const link = GITHUB_PULL_REQUEST.test(url) ? `[${name}](${url})` : name;
  const author = authorLogin === null ? '' : ` · ${plain(authorLogin)}`;
  return `${link} ${plain(title)}${author}`;
}
