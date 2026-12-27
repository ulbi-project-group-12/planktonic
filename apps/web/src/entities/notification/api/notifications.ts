'use client';

import { useInfiniteQuery } from '@tanstack/react-query';
import type { ListNotificationsResponse, NotificationItem } from '@app/contracts';
import { getNotificationListQueryKey, notificationList } from '@/shared/api';

/** A page as an api older than this client sends it: rows without the `task` field. */
type ReceivedPage = Omit<ListNotificationsResponse, 'items'> & {
  items: (Omit<NotificationItem, 'task'> & Partial<Pick<NotificationItem, 'task'>>)[];
};

/**
 * One page with every row in the current shape. The client does not check answers against the
 * schema, so an api rolled back under an open tab (UL-345) is evened out here; the schema of
 * `notification:new` does the same for events.
 */
async function readPage(
  cursor: string | undefined,
  signal: AbortSignal,
): Promise<ListNotificationsResponse> {
  const page = (await notificationList(cursor === undefined ? {} : { cursor }, {
    signal,
  })) as ReceivedPage;
  return { ...page, items: page.items.map((item) => ({ ...item, task: item.task ?? null })) };
}

/**
 * The caller's notifications, newest first, page by page (UL-341). The list is read when the center
 * opens and on focus; in between `notification:new` adds to it live (UL-342, `useNotificationEvents`).
 */
export function useNotifications({ enabled = true }: { enabled?: boolean } = {}) {
  return useInfiniteQuery({
    queryKey: getNotificationListQueryKey(),
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) => readPage(pageParam, signal),
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    enabled,
  });
}
