'use client';

import Link from 'next/link';
import { useRef, useState } from 'react';
import { Bell } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { NotificationRow, notificationView, useNotifications } from '@/entities/notification';
import { useNotificationGetUnreadCount } from '@/shared/api';
import { cn } from '@/shared/lib';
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
} from '@/shared/ui';

/**
 * The bell in the header and the notification center behind it (UL-341): the caller's
 * notifications, newest first, with loading, empty and error states. The list loads when the
 * center first opens and follows `notification:new` live (UL-342); the badge on the bell counts
 * the unread ones. Reading them away comes with UL-343.
 */
export function NotificationCenter({ className }: { className?: string }) {
  const t = useTranslations('layout.notifications');
  const [open, setOpen] = useState(false);
  // The tooltip is gone while the center is open, and the focus it hands back shows none.
  const [tipOpen, setTipOpen] = useState(false);
  const menuUsedRef = useRef(false);
  const [opened, setOpened] = useState(false);
  const notifications = useNotifications({ enabled: opened });
  const unreadCount = useNotificationGetUnreadCount();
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
    menuUsedRef.current = true;
    setTipOpen(false);
    // The list follows notification:new live, but a reopen still reads it again: events are at
    // most once, and a fresh read is the cheapest way to settle whatever the stream missed.
    if (opened) void notifications.refetch();
    else setOpened(true);
  };

  const label = count > 0 ? t('triggerUnread', { count }) : t('trigger');
  const items = notifications.data?.pages.flatMap((page) => page.items) ?? [];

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
            const href = notificationView(item.type).href(item);
            return (
              <li key={item.id}>
                {href === undefined ? (
                  // Still a menu item: arrows reach it and Radix scrolls it into view, so a
                  // keyboard user can read every row. Selecting it does nothing.
                  <DropdownItem
                    className="h-auto cursor-default items-start py-2"
                    onSelect={(event) => {
                      event.preventDefault();
                    }}
                  >
                    <NotificationRow item={item} />
                  </DropdownItem>
                ) : (
                  <DropdownItem asChild className="h-auto items-start py-2">
                    <Link href={href}>
                      <NotificationRow item={item} />
                    </Link>
                  </DropdownItem>
                )}
              </li>
            );
          })}
        </ul>
        {notifications.hasNextPage ? (
          <>
            <DropdownSeparator />
            <DropdownItem
              className="justify-center font-bold text-brand-text"
              disabled={notifications.isFetchingNextPage}
              onSelect={(event) => {
                // Keep the center open while the older page loads.
                event.preventDefault();
                void notifications.fetchNextPage();
              }}
            >
              {notifications.isFetchingNextPage ? <Spinner size="s" /> : null}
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
        <span
          className="inline-flex"
          onFocus={(event) => {
            if (menuUsedRef.current) event.preventDefault();
            menuUsedRef.current = false;
          }}
        >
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
      <DropdownContent align="end" className="max-h-[min(32rem,80svh)] w-80 overflow-y-auto">
        <DropdownLabel>{t('title')}</DropdownLabel>
        <DropdownSeparator />
        {body()}
      </DropdownContent>
    </Dropdown>
  );
}
