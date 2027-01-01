import { useFormatter, useNow } from 'next-intl';
import type { NotificationItem } from '@app/contracts';
import { cn } from '@/shared/lib';
import { Typography } from '@/shared/ui';
import { notificationView } from './notification-views';

interface NotificationRowProps {
  item: NotificationItem;
  /** For a control that is named by what the row says. */
  id?: string;
  className?: string;
}

/**
 * One notification: the type's icon, its text and how long ago (UL-341). What each type shows
 * comes from `notificationViews`; an unknown type shows the fallback view.
 */
export function NotificationRow({ item, id, className }: NotificationRowProps) {
  const format = useFormatter();
  // A long-open list keeps "5 minutes ago" true.
  const now = useNow({ updateInterval: 60_000 });
  const view = notificationView(item.type);
  const Icon = view.icon;
  const createdAt = new Date(item.createdAt);

  return (
    <div id={id} className={cn('flex w-full min-w-0 items-start gap-3', className)}>
      <Icon className="mt-0.5 size-4 shrink-0 text-fg-muted" aria-hidden />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <Typography as="span" size="body-s" className="wrap-anywhere">
          <view.Text item={item} />
        </Typography>
        <Typography as="span" size="caption" color="text-muted">
          <time dateTime={item.createdAt} title={format.dateTime(createdAt, 'dateTime')}>
            {format.relativeTime(createdAt, now)}
          </time>
        </Typography>
      </div>
      {item.readAt === null ? (
        <span className="mt-1.5 size-2 shrink-0 rounded-full bg-brand-primary" aria-hidden />
      ) : null}
    </div>
  );
}
