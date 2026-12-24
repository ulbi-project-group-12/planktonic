'use client';

import { useInfiniteQuery } from '@tanstack/react-query';
import type { ListNotificationsResponse } from '@app/contracts';
import { getNotificationListQueryKey, notificationList } from '@/shared/api';

/**
 * The caller's notifications, newest first, page by page (UL-341). The list is read when the center
 * opens and on focus; in between `notification:new` adds to it live (UL-342, `useNotificationEvents`).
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
