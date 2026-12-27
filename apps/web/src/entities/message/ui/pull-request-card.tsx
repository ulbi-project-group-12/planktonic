import type { LucideIcon } from 'lucide-react';
import {
  CircleCheck,
  CircleMinus,
  CircleX,
  Eye,
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
  GitPullRequestDraft,
  MessageSquareWarning,
  UserCheck,
} from 'lucide-react';
import { useTranslations } from 'next-intl';
import type { PullRequestSummary } from '@app/contracts';
import { cn } from '@/shared/lib';
import { GithubMark, Typography } from '@/shared/ui';

const GITHUB_URL_PREFIX = 'https://github.com/';

interface Mark {
  icon: LucideIcon;
  tone: string;
}

const STATE_MARKS: Record<PullRequestSummary['state'], Mark> = {
  OPEN: { icon: GitPullRequest, tone: 'text-success' },
  DRAFT: { icon: GitPullRequestDraft, tone: 'text-fg-muted' },
  MERGED: { icon: GitMerge, tone: 'text-info' },
  CLOSED: { icon: GitPullRequestClosed, tone: 'text-danger' },
};

const CI_MARKS: Record<NonNullable<PullRequestSummary['ciState']>, Mark> = {
  SUCCESS: { icon: CircleCheck, tone: 'text-success' },
  FAILURE: { icon: CircleX, tone: 'text-danger' },
  NEUTRAL: { icon: CircleMinus, tone: 'text-fg-muted' },
};

const REVIEW_MARKS = {
  APPROVED: { icon: UserCheck, tone: 'text-success' },
  CHANGES_REQUESTED: { icon: MessageSquareWarning, tone: 'text-warning' },
  requested: { icon: Eye, tone: 'text-fg-muted' },
} satisfies Record<string, Mark>;

/** One slot of the status row: it keeps its height when there is nothing to say. */
function Status({ mark, word }: { mark?: Mark; word?: string }) {
  const Icon = mark?.icon;
  return (
    <div className="flex h-6 min-w-0 items-center gap-1.5">
      {Icon !== undefined && word !== undefined ? (
        <>
          <Icon className={cn('size-3.5 shrink-0', mark?.tone)} aria-hidden />
          <span className="truncate text-caption text-fg-primary">{word}</span>
        </>
      ) : null}
    </div>
  );
}

/**
 * A pull request as the server knows it now (UL-332). It has one height in every state: the title
 * keeps two lines and each status keeps its slot, so an update never moves the feed. The title and
 * the login come from GitHub and are only ever text. It fetches nothing.
 */
function PullRequestCard({
  pullRequest,
  className,
}: {
  pullRequest: PullRequestSummary;
  className?: string;
}) {
  const t = useTranslations('chat.pullRequest');
  const { number, title, url, authorLogin, state, ciState, reviewState, reviewRequested } =
    pullRequest;
  const stateWord = t(`state.${state}`);
  const ciWord = ciState === null ? undefined : t(`ci.${ciState}`);
  // A verdict wins over the people still asked.
  const review = reviewState ?? (reviewRequested > 0 ? 'requested' : null);
  const reviewWord =
    review === null ? undefined : t(`review.${review}`, { count: reviewRequested });
  const author = authorLogin === null ? t('unknownAuthor') : t('author', { login: authorLogin });
  const details = [author, stateWord, ciWord, reviewWord].filter(Boolean).join(', ');
  const titleClass = 'line-clamp-2 wrap-anywhere text-body-s font-bold';

  return (
    <div
      role="group"
      aria-label={t('cardName', { number: String(number), title, details })}
      data-testid="pull-request-card"
      className={cn(
        '@container flex max-w-xl min-w-0 flex-col gap-1 rounded-lg border border-line bg-surface px-3 py-2',
        className,
      )}
    >
      <div className="flex items-center gap-1.5 text-caption text-fg-muted">
        <GithubMark className="size-3.5 shrink-0" />
        <span className="truncate">{t('label')}</span>
        <span>{t('number', { number: String(number) })}</span>
      </div>
      <div className="min-h-[2lh] text-body-s">
        {url.startsWith(GITHUB_URL_PREFIX) ? (
          <a
            href={url}
            target="_blank"
            rel="noopener noreferrer"
            className={cn(titleClass, 'text-brand-text hover:underline')}
          >
            {title}
          </a>
        ) : (
          <span className={cn(titleClass, 'text-fg-primary')}>{title}</span>
        )}
      </div>
      <Typography as="p" size="caption" color="text-muted" className="truncate">
        {author}
      </Typography>
      <div className="grid grid-cols-1 gap-x-3 @lg:grid-cols-3">
        <Status mark={STATE_MARKS[state]} word={stateWord} />
        <Status mark={ciState === null ? undefined : CI_MARKS[ciState]} word={ciWord} />
        <Status mark={review === null ? undefined : REVIEW_MARKS[review]} word={reviewWord} />
      </div>
    </div>
  );
}

export { PullRequestCard };
