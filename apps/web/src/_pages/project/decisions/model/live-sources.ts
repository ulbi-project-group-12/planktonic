import { type QueryClient, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import {
  CHANNEL_REMOVED_EVENT,
  ChannelRemovedEvent,
  type ListDecisionsResponse,
} from '@app/contracts';
import { decisionKeys } from '@/entities/decision';
import { type AppSocket, getSocket } from '@/shared/api';

/**
 * Keeps the links of an open decision log in step with the reader's channels (UL-873). A lost
 * channel (`channel:removed`) takes the ids of its messages off the page at once, whatever the read
 * that follows answers; that read replaces one in flight, which may predate the loss. An event sent
 * while the socket was down is covered by the catch-up of every project list after a reconnect.
 */
export function subscribeToDecisionSources(
  workspaceSlug: string,
  projectKey: string,
  queryClient: QueryClient,
  socket: Pick<AppSocket, 'on' | 'off'>,
): () => void {
  const queryKey = decisionKeys.list(workspaceSlug, projectKey);

  const onChannelRemoved = (payload: unknown) => {
    const parsed = ChannelRemovedEvent.safeParse(payload);
    if (!parsed.success) return;
    const lost = new Set(parsed.data.channelIds.map((id) => id.toLowerCase()));
    const isLost = ({ sourceMessage }: ListDecisionsResponse[number]) =>
      typeof sourceMessage?.channelId === 'string' &&
      lost.has(sourceMessage.channelId.toLowerCase());

    const shown = queryClient.getQueryData<ListDecisionsResponse>(queryKey);
    const affected = shown?.some(isLost) ?? false;
    if (!affected && queryClient.getQueryState(queryKey)?.fetchStatus === 'idle') return;
    // Before the cancel: a cancelled read goes back to the data last set by hand.
    if (shown && affected) {
      queryClient.setQueryData<ListDecisionsResponse>(
        queryKey,
        shown.map((decision) =>
          isLost(decision)
            ? {
                ...decision,
                sourceMessage: {
                  messageId: null,
                  channelId: null,
                  deleted: false,
                  channelReadable: false,
                },
              }
            : decision,
        ),
      );
    }
    void queryClient
      .cancelQueries({ queryKey })
      .then(() => queryClient.invalidateQueries({ queryKey }));
  };

  socket.on(CHANNEL_REMOVED_EVENT, onChannelRemoved);
  return () => {
    socket.off(CHANNEL_REMOVED_EVENT, onChannelRemoved);
  };
}

/** Subscribes the open decision log while the page is mounted. */
export function useLiveDecisionSources(workspaceSlug: string, projectKey: string): void {
  const queryClient = useQueryClient();
  useEffect(
    () => subscribeToDecisionSources(workspaceSlug, projectKey, queryClient, getSocket()),
    [workspaceSlug, projectKey, queryClient],
  );
}
