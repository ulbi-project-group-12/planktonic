'use client';

import { useInfiniteQuery } from '@tanstack/react-query';
import type { ListNotificationsResponse } from '@app/contracts';
import { getNotificationListQueryKey, notificationList } from '@/shared/api';

/**
 * The caller's notifications, newest first, page by page (UL-341). No live updates yet (UL-342):
 * the list is read when the center opens and on focus, and is correct after a reload.
 */
export function useNotifications({ enabled = true }: { enabled?: boolean } = {}) {
  return useInfiniteQuery({
    queryKey: getNotificationListQueryKey(),
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      notificationList(pageParam === undefined ? {} : { cursor: pageParam }, {
        signal,
      }) as Promise<ListNotificationsResponse>,
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    enabled,
  });
}
