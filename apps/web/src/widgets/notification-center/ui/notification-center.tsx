'use client';

import Link from 'next/link';
import { useRef, useState } from 'react';
import { Bell } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { NotificationRow, notificationView, useNotifications } from '@/entities/notification';
import { cn } from '@/shared/lib';
import {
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
 * center first opens; the live badge and reading come with UL-342 and UL-343.
 */
export function NotificationCenter({ className }: { className?: string }) {
  const t = useTranslations('layout.notifications');
  const [open, setOpen] = useState(false);
  // The tooltip is gone while the center is open, and the focus it hands back shows none.
  const [tipOpen, setTipOpen] = useState(false);
  const menuUsedRef = useRef(false);
  const [opened, setOpened] = useState(false);
  const notifications = useNotifications({ enabled: opened });

  const onOpenChange = (next: boolean) => {
    setOpen(next);
    if (!next) return;
    menuUsedRef.current = true;
    setTipOpen(false);
    // No live updates yet (UL-342): opening the center again is how a user checks for new ones.
    if (opened) void notifications.refetch();
    else setOpened(true);
  };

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
      <Tooltip content={t('trigger')} side="bottom" open={tipOpen} onOpenChange={setTipOpen}>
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
              className={cn(className)}
              aria-label={t('trigger')}
            >
              <Bell className="size-5" />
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
