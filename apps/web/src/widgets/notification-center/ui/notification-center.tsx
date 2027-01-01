'use client';

import Link from 'next/link';
import { type MouseEvent, useId, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Bell, Check, CheckCheck } from 'lucide-react';
import { useTranslations } from 'next-intl';
import {
  applyNotificationRead,
  isGithubHref,
  notificationHref,
  NotificationRow,
  useNotifications,
} from '@/entities/notification';
import {
  getSessionStamp,
  useApiErrorText,
  useNotificationGetUnreadCount,
  useNotificationMarkAllRead,
  useNotificationMarkRead,
} from '@/shared/api';
import { cn } from '@/shared/lib';
import { toast } from '@/shared/ui/toast';
import {
  Badge,
  Button,
  Dropdown,
  DropdownContent,
  DropdownItem,
  DropdownLabel,
  DropdownSeparator,
  DropdownTrigger,
  Skeleton,
  Spinner,
  Tooltip,
  Typography,
  useQuietFocusReturn,
} from '@/shared/ui';

/**
 * The bell in the header and the notification center behind it (UL-341): the caller's
 * notifications, newest first, with loading, empty and error states. The list loads when the
 * center first opens and follows `notification:new` live (UL-342); the badge on the bell counts
 * the unread ones, and `notification:read` extinguishes rows and the badge in every tab (UL-343).
 */
export function NotificationCenter({ className }: { className?: string }) {
  const t = useTranslations('layout.notifications');
  const [open, setOpen] = useState(false);
  // The tooltip is gone while the center is open, and the focus it hands back shows none.
  const [tipOpen, setTipOpen] = useState(false);
  const focusReturn = useQuietFocusReturn();
  const [opened, setOpened] = useState(false);
  const notifications = useNotifications({ enabled: opened, isOnScreen: open });
  const unreadCount = useNotificationGetUnreadCount();
  const apiErrorText = useApiErrorText();
  const queryClient = useQueryClient();
  const rowId = useId();
  const readFailed = (error: unknown) => {
    toast({ palette: 'danger', title: t('readFailed'), description: apiErrorText(error) });
  };
  // No optimistic cache write: the answer goes through the same handler as `notification:read`, so
  // this tab is right even when its event is lost, and a read applied twice changes nothing (UL-343).
  const readMutation = {
    onMutate: () => ({ session: getSessionStamp() }),
    onError: (error: unknown, _variables: unknown, context: { session: string } | undefined) => {
      if (context?.session === getSessionStamp()) readFailed(error);
    },
  };
  const markRead = useNotificationMarkRead({
    mutation: {
      ...readMutation,
      onSuccess: ({ id, readAt }, _variables, context) => {
        if (context.session !== getSessionStamp()) return;
        applyNotificationRead(queryClient, { id, readAt });
      },
    },
  });
  const markAllRead = useNotificationMarkAllRead({
    mutation: {
      ...readMutation,
      onSuccess: ({ upTo }, _variables, context) => {
        if (context.session !== getSessionStamp()) return;
        applyNotificationRead(queryClient, { all: true, upTo });
      },
    },
  });
  const loadedCount = unreadCount.data?.unreadCount;
  const count = loadedCount ?? 0;
  // Screen readers hear a count that rose while the page was open: not the first one, not a lower.
  const [knownCount, setKnownCount] = useState(loadedCount);
  const [rose, setRose] = useState(false);
  if (loadedCount !== knownCount) {
    setKnownCount(loadedCount);
    setRose(knownCount !== undefined && count > knownCount);
  }

  const onOpenChange = (next: boolean) => {
    setOpen(next);
    if (!next) return;
    setTipOpen(false);
    // The list follows notification:new live, but a reopen still reads it again: events are at
    // most once, and a fresh read is the cheapest way to settle whatever the stream missed.
    // A reread that runs already is joined: a reconnect has replaced any that was asked before it.
    if (opened) void notifications.refetch({ cancelRefetch: !notifications.isRefetching });
    else setOpened(true);
  };

  const label = count > 0 ? t('triggerUnread', { count }) : t('trigger');
  // A press during a reread waits for it: a next page would cancel it and keep the older rows.
  // The item is off while it waits, so a second press asks for no second page.
  const [waiting, setWaiting] = useState(false);
  const loadMore = async () => {
    if (notifications.isRefetching) {
      const session = getSessionStamp();
      setWaiting(true);
      try {
        const { isSuccess } = await notifications.refetch({ cancelRefetch: false });
        // A sign-out cancels the reread, which then looks successful.
        if (!isSuccess || session !== getSessionStamp()) return;
      } finally {
        setWaiting(false);
      }
    }
    await notifications.fetchNextPage();
  };
  const loadingMore = waiting || notifications.isFetchingNextPage;
  const items = notifications.data?.pages.flatMap((page) => page.items) ?? [];
  const readOne = (item: (typeof items)[number]) => {
    if (item.readAt === null) markRead.mutate({ id: item.id });
  };
  const hasUnread = count > 0 || items.some((item) => item.readAt === null);

  const body = () => {
    if (notifications.isPending) {
      return (
        <div role="status" aria-label={t('loading')} className="flex flex-col gap-2 p-2">
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-10 w-full" />
        </div>
      );
    }
    if (notifications.isError) {
      return (
        <div className="flex flex-col items-start gap-2 p-2">
          <Typography size="body-s" color="text-secondary">
            {t('loadFailed')}
          </Typography>
          {/* A menu item, not a plain button: Radix moves focus between items only. */}
          <DropdownItem
            className="font-bold text-brand-text"
            onSelect={(event) => {
              event.preventDefault();
              void notifications.refetch();
            }}
          >
            {t('retry')}
          </DropdownItem>
        </div>
      );
    }
    if (items.length === 0) {
      return (
        <Typography as="p" size="body-s" color="text-secondary" className="p-2">
          {t('empty')}
        </Typography>
      );
    }
    return (
      <>
        <ul aria-label={t('title')} className="flex flex-col">
          {items.map((item) => {
            const href = notificationHref(item);
            const contentId = `${rowId}-${item.id}-content`;
            const unread =
              item.readAt === null ? <span className="sr-only">{t('unread')}</span> : null;
            // Opening must not wait for the read answer; the answer or the realtime event
            // extinguishes the row and the badge when it arrives (UL-343/344).
            const readOnOpen = {
              onClick: () => {
                readOne(item);
              },
              onAuxClick: (event: MouseEvent) => {
                // A middle click opens it in a new tab and sends no `click`.
                if (event.button === 1) readOne(item);
              },
            };
            return (
              <li key={item.id} className="flex items-start gap-1">
                {href === undefined ? (
                  // Still a menu item: arrows reach it and Radix scrolls it into view, so a
                  // keyboard user can read every row. Selecting it does nothing: there is nowhere
                  // safe to open, and the check button remains the explicit read action.
                  <DropdownItem
                    id={`${rowId}-${item.id}`}
                    className="h-auto min-w-0 flex-1 cursor-default items-start py-2"
                    onSelect={(event) => {
                      event.preventDefault();
                    }}
                  >
                    <NotificationRow id={contentId} item={item} />
                    {unread}
                  </DropdownItem>
                ) : (
                  <DropdownItem
                    asChild
                    id={`${rowId}-${item.id}`}
                    className="h-auto min-w-0 flex-1 items-start py-2"
                  >
                    {isGithubHref(href) ? (
                      // Its own tab: the read request lives on in this one.
                      <a href={href} target="_blank" rel="noopener noreferrer" {...readOnOpen}>
                        <NotificationRow id={contentId} item={item} />
                        <span className="sr-only">{t('review.opensGithub')}</span>
                        {unread}
                      </a>
                    ) : (
                      <Link href={href} {...readOnOpen}>
                        <NotificationRow id={contentId} item={item} />
                        {unread}
                      </Link>
                    )}
                  </DropdownItem>
                )}
                {item.readAt === null ? (
                  <DropdownItem
                    // Named by its own label and what its row says: "Mark read" alone repeats on
                    // every row, and where the link of the row leads is not about this button.
                    id={`${rowId}-${item.id}-read`}
                    aria-label={t('markRead')}
                    aria-labelledby={`${rowId}-${item.id}-read ${contentId}`}
                    className="mt-1 size-7 shrink-0 justify-center px-0"
                    onSelect={(event) => {
                      event.preventDefault();
                      readOne(item);
                    }}
                  >
                    <Check className="size-4" aria-hidden />
                  </DropdownItem>
                ) : null}
              </li>
            );
          })}
        </ul>
        {notifications.hasNextPage ? (
          <>
            <DropdownSeparator />
            <DropdownItem
              className="justify-center font-bold text-brand-text"
              disabled={loadingMore}
              onSelect={(event) => {
                // Keep the center open while the older page loads.
                event.preventDefault();
                void loadMore();
              }}
            >
              {loadingMore ? <Spinner size="s" /> : null}
              {t('loadMore')}
            </DropdownItem>
          </>
        ) : null}
      </>
    );
  };

  return (
    <Dropdown open={open} onOpenChange={onOpenChange}>
      <span role="status" className="sr-only">
        {rose ? t('triggerUnread', { count }) : null}
      </span>
      <Tooltip content={label} side="bottom" open={tipOpen} onOpenChange={setTipOpen}>
        <span className="inline-flex" onFocus={focusReturn.onFocus}>
          <DropdownTrigger>
            <Button
              variant="secondary"
              size="icon"
              className={cn('relative', className)}
              aria-label={label}
            >
              <Bell className="size-5" />
              {count > 0 ? (
                <span aria-hidden className="absolute -top-2 -right-1 flex">
                  <Badge count={count} className="h-4 min-w-4 px-1" />
                </span>
              ) : null}
            </Button>
          </DropdownTrigger>
        </span>
      </Tooltip>
      <DropdownContent
        align="end"
        className="max-h-[min(32rem,80svh)] w-80 overflow-y-auto"
        onCloseAutoFocus={focusReturn.expectReturn}
      >
        <DropdownLabel>{t('title')}</DropdownLabel>
        <DropdownItem
          disabled={!hasUnread || markAllRead.isPending}
          onSelect={(event) => {
            // The dots and the badge fade in place; the center does not close and reopen for it.
            event.preventDefault();
            if (hasUnread) markAllRead.mutate();
          }}
        >
          {markAllRead.isPending ? (
            <Spinner size="s" />
          ) : (
            <CheckCheck className="size-4" aria-hidden />
          )}
          {t('readAll')}
        </DropdownItem>
        <DropdownSeparator />
        {body()}
      </DropdownContent>
    </Dropdown>
  );
}
