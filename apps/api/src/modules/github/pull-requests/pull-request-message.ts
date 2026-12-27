// What a pull request looks like in the messenger (UL-330, UL-331): its message as text, and its state
// as data.
import {
  MENTION_PATTERN,
  type PullRequestCiState,
  type PullRequestReviewState,
  type PullRequestState,
  type PullRequestSummary,
} from '@app/contracts';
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

// In English, as they are stored: a client that knows `pullRequest` shows its own words.
const STATE: Record<PullRequestState, string> = {
  OPEN: 'Open',
  DRAFT: 'Draft',
  CLOSED: 'Closed',
  MERGED: 'Merged',
};
const CHECKS: Record<PullRequestCiState, string> = {
  SUCCESS: 'Checks passed',
  FAILURE: 'Checks failed',
  NEUTRAL: 'Checks inconclusive',
};
const REVIEW: Record<PullRequestReviewState, string> = {
  APPROVED: 'Approved',
  CHANGES_REQUESTED: 'Changes requested',
};

/**
 * The message about a pull request in Markdown, one line. The title stays out of the link: a task
 * key in it then leads to the task, and brackets in it do not break the link in `body_text`.
 *
 * **It must say everything `PullRequestSummary` holds** (UL-331): the message is written again only
 * when this text changes, so clients would not hear of a field that is missing here. The summary is
 * taken whole, and the rest of it must be empty, so that a new field does not compile until it is
 * here.
 */
export function pullRequestMessageBody(summary: PullRequestSummary): string {
  const { number, title, url, authorLogin, state, ciState, reviewState, reviewRequested, ...rest } =
    summary;
  rest satisfies Record<string, never>;
  const name = `PR #${String(number)}`;
  const link = GITHUB_PULL_REQUEST.test(url) ? `[${name}](${url})` : name;
  const author = authorLogin === null ? '' : ` · ${plain(authorLogin)}`;
  const status = [
    STATE[state],
    ciState && CHECKS[ciState],
    reviewState && REVIEW[reviewState],
    reviewRequested > 0 && `Review requested: ${String(reviewRequested)}`,
  ].filter(Boolean);
  return `${link} ${plain(title)}${author} · ${status.join(' · ')}`;
}
