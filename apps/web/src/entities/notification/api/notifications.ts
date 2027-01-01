'use client';

import { useInfiniteQuery } from '@tanstack/react-query';
import type { ListNotificationsResponse, NotificationItem } from '@app/contracts';
import { getNotificationListQueryKey, notificationList } from '@/shared/api';

/** The fields an api older than this client leaves out of a row. */
type NewerField = 'task' | 'pullRequest';

/** A page as such an api sends it. */
type ReceivedPage = Omit<ListNotificationsResponse, 'items'> & {
  items: (Omit<NotificationItem, NewerField> & Partial<Pick<NotificationItem, NewerField>>)[];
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
  return {
    ...page,
    items: page.items.map((item) => ({
      ...item,
      task: item.task ?? null,
      pullRequest: item.pullRequest ?? null,
    })),
  };
}

/**
 * The caller's notifications, newest first, page by page (UL-341). The list is read when the center
 * opens and on focus; in between `notification:new` adds to it live (UL-342, `useNotificationEvents`).
 * `isOnScreen` says whether the rows are seen now: a closed center still reads the list, but its old
 * rows do not wait for the read after a reconnect (UL-1113, `keepUnconfirmedRowsOut`).
 */
export function useNotifications({
  enabled = true,
  isOnScreen,
}: {
  enabled?: boolean;
  isOnScreen: boolean;
}) {
  return useInfiniteQuery({
    queryKey: getNotificationListQueryKey(),
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) => readPage(pageParam, signal),
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    enabled,
    meta: { isOnScreen },
  });
}
