import { useFormatter, useNow, useTranslations } from 'next-intl';
import type { ThreadSummary } from '@app/contracts';
import { AvatarGroup, Typography } from '@/shared/ui';

interface MessageThreadLineProps {
  thread: ThreadSummary;
  /** Display names by user id; an unknown replier gets the generic "Member". */
  authorNames?: ReadonlyMap<string, string>;
  onOpen: () => void;
}

/**
 * The line under a message with replies (UL-244): the newest repliers' avatars, "N replies" and
 * when the last one came. The whole line is one button that opens the thread panel (UL-243).
 * Its height is fixed, so the row grows in one step when the first reply arrives.
 */
export function MessageThreadLine({ thread, authorNames, onOpen }: MessageThreadLineProps) {
  const t = useTranslations('chat.feed.threadLine');
  const format = useFormatter();
  // Rows are memoized, so "5 minutes ago" needs its own clock to stay true.
  const now = useNow({ updateInterval: 60_000 });
  const users = thread.recentReplierIds.map((id) => ({
    id,
    name: authorNames?.get(id) ?? t('unknownReplier'),
  }));
  const count = t('replies', { count: thread.replyCount });
  const lastReplyAt = new Date(thread.lastReplyAt);
  const ago = format.relativeTime(lastReplyAt, now);

  return (
    <button
      type="button"
      onClick={onOpen}
      aria-label={t('open', { replies: count, ago })}
      className="mt-1 flex h-7 w-fit max-w-full items-center gap-2 rounded-button px-1 text-left hover:bg-surface focus-visible:ring-2 focus-visible:ring-brand-ring focus-visible:outline-none"
    >
      {users.length > 0 ? <AvatarGroup users={users} max={3} size="s" /> : null}
      <Typography as="span" size="caption" weight="700" className="text-brand-text">
        {count}
      </Typography>
      <Typography as="span" size="caption" color="text-muted" className="truncate">
        <time dateTime={thread.lastReplyAt}>{t('lastReply', { ago })}</time>
      </Typography>
    </button>
  );
}
