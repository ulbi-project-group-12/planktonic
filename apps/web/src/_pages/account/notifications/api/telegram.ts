import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  getTelegramStatusQueryKey,
  telegramStartLink,
  telegramUnlink,
  useTelegramStatus,
} from '@/shared/api';

// While a link is open the status is polled, so the page shows "linked" soon after the person
// presses Start in Telegram; the bot answers there, and nothing else tells this tab.
const POLL_WHILE_LINKING_MS = 3000;

/**
 * GET /api/users/me/telegram. `waitingSince` is the `linkedAt` seen when a fresh link was made
 * (`null` if none), or `undefined` while no link is open: the status is polled until `linkedAt`
 * differs from it, which means the link was used.
 */
export function useTelegramLinkStatus(waitingSince: string | null | undefined) {
  return useTelegramStatus({
    query: {
      refetchInterval: (query) =>
        waitingSince !== undefined && (query.state.data?.linkedAt ?? null) === waitingSince
          ? POLL_WHILE_LINKING_MS
          : false,
    },
  });
}

/** POST /api/users/me/telegram/link: a one-time t.me address, valid for ten minutes. */
export function useStartTelegramLink() {
  return useMutation({ mutationFn: () => telegramStartLink() });
}

// The status reloads on failure too: a request whose answer was lost may still have unlinked, and
// the screen must show what the server has.
/** DELETE /api/users/me/telegram: idempotent; the bot confirms in the chat. */
export function useUnlinkTelegram() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => telegramUnlink(),
    onSettled: () => queryClient.invalidateQueries({ queryKey: getTelegramStatusQueryKey() }),
  });
}
