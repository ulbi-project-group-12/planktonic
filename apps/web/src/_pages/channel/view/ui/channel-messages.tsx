import { useQueryClient } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ArrowDown, Pencil, Trash2 } from 'lucide-react';
import { Virtuoso, type VirtuosoHandle } from 'react-virtuoso';
import type { MessageResponse } from '@app/contracts';
import { MessageRow } from '@/entities/message';
import { useWorkspaceMembers } from '@/entities/workspace';
import { hasApiStatus, useAuthMe } from '@/shared/api';
import { Button, Skeleton, Spinner, Typography } from '@/shared/ui';
import { useMessageEditing } from '../model/message-editing';
import {
  returnToLatestMessages,
  useChannelMessages,
  useLiveChannelMessages,
} from '../model/messages';
import { MessageDeleteDialog } from './message-delete-dialog';
import { MessageEditor } from './message-editor';

interface ChannelMessagesProps {
  workspaceSlug: string;
  channelId: string;
  /**
   * Changes each time this user sends a message from the composer: the feed then follows to the
   * newest end even if the user had scrolled up, so the sender lands on what they just posted.
   */
  sentCount?: number;
  /** An archived channel is read-only: its messages offer no Edit or Delete. */
  isArchived?: boolean;
}

/** How close to the end (px) still counts as "reading the newest messages". */
const AT_BOTTOM_SLACK_PX = 48;
const LOAD_OLDER_THRESHOLD_PX = 120;
// Virtuoso requires positive indices. Leave room to prepend the channel's history.
const INITIAL_ITEM_INDEX = 1_000_000_000;
/** Frames over which a prepend keeps the reading position while rows are measured. */
const RESTORE_FRAMES = 6;
/** Input that starts a scroll of the user's own: it ends the restoring of the reading position. */
const USER_SCROLL_EVENTS = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const;

function isAtBottom(list: HTMLElement): boolean {
  return list.scrollHeight - list.scrollTop - list.clientHeight <= AT_BOTTOM_SLACK_PX;
}

/** Where the reader was in one channel: a row's `seq` means nothing in another channel. */
interface ReadingPosition {
  channelId: string;
  seq: string;
  top: number;
}

function readPosition(scroller: HTMLElement, channelId: string): ReadingPosition | undefined {
  const top = scroller.getBoundingClientRect().top;
  for (const row of scroller.querySelectorAll<HTMLElement>('[data-message-seq]')) {
    const rect = row.getBoundingClientRect();
    const seq = row.dataset.messageSeq;
    if (seq && rect.bottom > top) return { channelId, seq, top: rect.top - top };
  }
  return undefined;
}

/** The virtualized feed of the open channel, oldest first, with author and time. */
export function ChannelMessages({
  workspaceSlug,
  channelId,
  sentCount = 0,
  isArchived = false,
}: ChannelMessagesProps) {
  const t = useTranslations('chat.feed');
  const tCommon = useTranslations('common.actions');
  const queryClient = useQueryClient();
  const messages = useChannelMessages(channelId);
  useLiveChannelMessages(channelId);
  const members = useWorkspaceMembers(workspaceSlug);
  const me = useAuthMe();
  // The inline edit lives here, not in the editor: the virtual list unmounts rows scrolled out of
  // view and the feed may pass through its error state, and neither may lose the draft or the
  // outcome of a save. Switching channels leaves the draft behind.
  const editing = useMessageEditing(channelId);
  const editingId = editing.draft?.messageId;
  const { close: closeEditor } = editing;
  const [deletingMessage, setDeletingMessage] = useState<MessageResponse | null>(null);
  // The feed is not remounted on a channel switch: a delete chosen in the previous channel must not
  // stay open here (its DELETE would go to this channel with the other channel's message id).
  const [deletingIn, setDeletingIn] = useState(channelId);
  if (deletingIn !== channelId) {
    setDeletingIn(channelId);
    setDeletingMessage(null);
  }
  const listRef = useRef<VirtuosoHandle>(null);
  const scrollerRef = useRef<HTMLElement | null>(null);
  const readingPositionRef = useRef<ReadingPosition | undefined>(undefined);
  const setScroller = useCallback((element: HTMLElement | Window | null) => {
    scrollerRef.current = element instanceof HTMLElement ? element : null;
  }, []);
  const deferredOlderChannelRef = useRef<string | undefined>(undefined);
  const { fetchNextPage, hasNextPage, isFetching, isFetchingNextPage, isFetchNextPageError } =
    messages;
  const accessDenied =
    hasApiStatus(messages.error, 401) ||
    hasApiStatus(messages.error, 403) ||
    hasApiStatus(messages.error, 404);
  const hasFeedError = messages.isLoadingError || accessDenied;
  const viewingHistory = messages.data?.isViewingHistory ?? false;
  const newestId = viewingHistory ? undefined : messages.data?.messages.at(-1)?.id;
  // Moving the first index back by the number of prepended rows keeps the reading position.
  const firstItemIndex = INITIAL_ITEM_INDEX + (messages.data?.offset ?? 0);

  const loadOlder = useCallback(() => {
    if (!hasNextPage || isFetching) return;
    const scroller = scrollerRef.current;
    readingPositionRef.current = scroller ? readPosition(scroller, channelId) : undefined;
    void fetchNextPage({ cancelRefetch: false });
  }, [channelId, fetchNextPage, hasNextPage, isFetching]);

  useEffect(() => {
    if (isFetching || deferredOlderChannelRef.current === undefined) return;
    const deferredChannel = deferredOlderChannelRef.current;
    deferredOlderChannelRef.current = undefined;
    const scroller = scrollerRef.current;
    if (
      deferredChannel === channelId &&
      scroller &&
      scroller.scrollTop <= LOAD_OLDER_THRESHOLD_PX &&
      !isAtBottom(scroller) &&
      !isFetchNextPageError
    ) {
      loadOlder();
    }
  }, [channelId, isFetching, isFetchNextPageError, loadOlder]);

  const oldestSeq = messages.data?.messages[0]?.seq;
  const previousOldestRef = useRef<{ channelId: string; seq: string | undefined } | undefined>(
    undefined,
  );
  const rows = messages.data?.messages;
  useLayoutEffect(() => {
    // Both refs outlive a channel switch (only the list is keyed by channel): a position or an
    // oldest seq recorded in another channel is never compared with or applied to this one.
    const recorded = previousOldestRef.current;
    const previous = recorded?.channelId === channelId ? recorded.seq : undefined;
    previousOldestRef.current = { channelId, seq: oldestSeq };
    if (readingPositionRef.current?.channelId !== channelId) readingPositionRef.current = undefined;
    if (messages.isFetchingNextPage) return;

    const anchor = readingPositionRef.current;
    readingPositionRef.current = undefined;
    const scroller = scrollerRef.current;
    if (!anchor || !scroller || !oldestSeq || !previous || BigInt(oldestSeq) >= BigInt(previous)) {
      return;
    }

    // Rows of different heights are measured over successive frames after a prepend. Only that shift
    // is compensated: once the user starts scrolling, the position is theirs and is left alone.
    let frame = 0;
    let attempts = 0;
    const userInput = new AbortController();
    const stop = () => {
      cancelAnimationFrame(frame);
      userInput.abort();
    };
    for (const type of USER_SCROLL_EVENTS) {
      scroller.addEventListener(type, stop, { passive: true, signal: userInput.signal });
    }
    const restore = () => {
      const row = scroller.querySelector(`[data-message-seq="${anchor.seq}"]`);
      if (row) {
        const drift =
          row.getBoundingClientRect().top - scroller.getBoundingClientRect().top - anchor.top;
        if (Math.abs(drift) > 1) scroller.scrollTop += drift;
      } else if (attempts === 1) {
        const index = rows?.findIndex((message) => message.seq === anchor.seq) ?? -1;
        if (index >= 0)
          listRef.current?.scrollToIndex({ index, align: 'start', offset: -anchor.top });
      }
      attempts += 1;
      if (attempts < RESTORE_FRAMES) {
        frame = requestAnimationFrame(restore);
      } else {
        stop();
      }
    };
    frame = requestAnimationFrame(restore);
    return stop;
  }, [channelId, messages.isFetchingNextPage, oldestSeq, rows]);

  // Whether the reader was at the newest end before the latest change. Updated on scroll, so it
  // describes the position the user chose, not the one a new message pushed the content to.
  const atBottomRef = useRef(true);
  const seenSentCountRef = useRef(sentCount);
  const seenNewestRef = useRef<string | undefined>(undefined);
  // The channel whose newest messages arrived while the reader was further up. Keyed by channel,
  // so switching channels never carries the button over.
  const [unseenIn, setUnseenIn] = useState<string | null>(null);
  const hasUnseen = unseenIn === channelId;
  // A feed shorter than its viewport never scrolls, so scrolling up cannot ask for history: it
  // gets a button instead. Keyed by channel, like `unseenIn`.
  const [fitsIn, setFitsIn] = useState<string | null>(null);
  const fitsViewport = fitsIn === channelId;

  // The edited message was deleted elsewhere and the feed now shows its tombstone (a refetch, a
  // focus, a reconnect): there is nothing left to save, so the editor closes.
  const editedDeleted =
    editingId !== undefined &&
    (rows?.some((message) => message.id === editingId && message.deletedAt !== null) ?? false);
  useEffect(() => {
    if (editedDeleted) closeEditor();
  }, [editedDeleted, closeEditor]);

  const memberNames = useMemo(
    () => new Map((members.data ?? []).map((member) => [member.userId, member.name])),
    [members.data],
  );

  const scrollToNewest = () => {
    listRef.current?.scrollToIndex({ index: 'LAST', align: 'end' });
    atBottomRef.current = true;
  };

  // A newly mounted virtual list opens at its newest message.
  useEffect(() => {
    atBottomRef.current = true;
    seenNewestRef.current = undefined;
  }, [channelId, hasFeedError, messages.isPending]);

  // A new newest message (live, or one's own) follows the reader only while they are at the end,
  // or when they have just sent it (also once the page is full: 50 rows stay 50). Someone reading
  // older messages keeps their place and gets a "new messages" button instead. A background
  // refetch with nothing new changes nothing.
  useEffect(() => {
    const justSent = seenSentCountRef.current !== sentCount;
    seenSentCountRef.current = sentCount;
    const previousNewest = seenNewestRef.current;
    seenNewestRef.current = newestId;
    // Virtuoso positions the first page itself after measuring the initial rows.
    if (newestId === undefined || previousNewest === undefined) return;
    if (atBottomRef.current || justSent) {
      scrollToNewest();
    } else {
      setUnseenIn(channelId);
    }
  }, [channelId, newestId, sentCount]);

  if (messages.isPending) {
    return (
      <div
        role="status"
        aria-label={t('loading')}
        className="flex min-h-0 flex-1 flex-col justify-end gap-3 py-2"
      >
        <Skeleton className="h-14 w-2/3" />
        <Skeleton className="h-14 w-4/5" />
        <Skeleton className="h-14 w-1/2" />
      </div>
    );
  }

  if (!messages.data || accessDenied) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-start justify-center gap-3">
        <Typography color="text-secondary">{t('loadFailed')}</Typography>
        <Button
          type="button"
          variant="secondary"
          loading={messages.isFetching}
          onClick={() => void messages.refetch()}
        >
          {tCommon('retry')}
        </Button>
      </div>
    );
  }

  if (messages.data.messages.length === 0) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 text-center">
        <Typography weight="700">{t('emptyTitle')}</Typography>
        <Typography color="text-secondary">{t('emptyHint')}</Typography>
      </div>
    );
  }

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <Virtuoso
        key={channelId}
        ref={listRef}
        scrollerRef={setScroller}
        role="log"
        aria-label={t('label')}
        className="min-h-0 flex-1 scroll-py-2 focus-visible:ring-2 focus-visible:ring-brand-ring focus-visible:ring-inset"
        data={messages.data.messages}
        firstItemIndex={firstItemIndex}
        initialTopMostItemIndex={{ index: 'LAST', align: 'end' }}
        computeItemKey={(_, message) => message.id}
        increaseViewportBy={{ top: 200, bottom: 200 }}
        totalListHeightChanged={(height) => {
          const viewport = scrollerRef.current?.clientHeight ?? 0;
          setFitsIn(viewport > 0 && height <= viewport ? channelId : null);
        }}
        onFocus={(event) => {
          if (event.target !== event.currentTarget && event.target instanceof HTMLElement) {
            event.target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
          }
        }}
        onScroll={(event) => {
          if (messages.isFetchingNextPage) {
            readingPositionRef.current = readPosition(event.currentTarget, channelId);
          }
          atBottomRef.current = isAtBottom(event.currentTarget);
          if (atBottomRef.current) setUnseenIn(null);
          if (
            !atBottomRef.current &&
            event.currentTarget.scrollTop <= LOAD_OLDER_THRESHOLD_PX &&
            !isFetchNextPageError
          ) {
            if (isFetching && !isFetchingNextPage && hasNextPage) {
              deferredOlderChannelRef.current = channelId;
            } else {
              loadOlder();
            }
          } else {
            deferredOlderChannelRef.current = undefined;
          }
        }}
        itemContent={(_, message) => (
          <div className="py-0.5">
            {editingId === message.id ? (
              <div className="px-3 py-2">
                <MessageEditor editing={editing} />
              </div>
            ) : (
              <MessageRow
                message={message}
                tabIndex={-1}
                className="focus-visible:ring-2 focus-visible:ring-brand-ring focus-visible:ring-inset"
                authorName={memberNames.get(message.authorId) ?? t('unknownAuthor')}
                isOwnMessage={message.authorId === me.data?.id}
                actions={[
                  {
                    id: 'edit',
                    label: t('editAction'),
                    icon: <Pencil className="size-3.5 text-fg-muted" />,
                    visible: ({ isOwnMessage }) =>
                      isOwnMessage && message.deletedAt == null && !isArchived,
                    // One draft at a time: another message's unsaved text is never replaced.
                    disabled: editingId !== undefined,
                    onSelect: () => {
                      editing.start(message);
                    },
                  },
                  {
                    id: 'delete',
                    label: t('deleteAction'),
                    icon: <Trash2 className="size-3.5" />,
                    danger: true,
                    visible: ({ isOwnMessage }) =>
                      isOwnMessage && message.deletedAt == null && !isArchived,
                    onSelect: () => {
                      setDeletingMessage(message);
                    },
                  },
                ]}
                timeAccessories={
                  message.deletedAt === null && message.editedAt !== null ? (
                    <Typography as="span" size="caption" color="text-muted">
                      {t('edited')}
                    </Typography>
                  ) : null
                }
              />
            )}
          </div>
        )}
      />
      {editingId !== undefined &&
      !messages.data.messages.some((message) => message.id === editingId) ? (
        // The edited message left the loaded pages: the draft stays editable below the feed.
        <div className="border-t border-line px-3 py-2">
          <MessageEditor editing={editing} />
        </div>
      ) : null}
      {messages.isFetchingNextPage ||
      messages.isFetchNextPageError ||
      (fitsViewport && hasNextPage) ? (
        <div className="absolute top-2 left-1/2 -translate-x-1/2">
          {messages.isFetchingNextPage ? (
            <Spinner size="s" role="status" aria-label={t('loadingOlder')} />
          ) : (
            <Button
              type="button"
              size="s"
              variant="secondary"
              disabled={isFetching}
              onClick={loadOlder}
            >
              {t(messages.isFetchNextPageError ? 'retryOlder' : 'loadOlder')}
            </Button>
          )}
        </div>
      ) : null}
      {hasUnseen || viewingHistory ? (
        <Button
          type="button"
          size="s"
          className="absolute bottom-3 left-1/2 -translate-x-1/2 shadow-md"
          onClick={() => {
            if (viewingHistory) {
              returnToLatestMessages(queryClient, channelId);
            } else {
              scrollToNewest();
            }
            setUnseenIn(null);
          }}
        >
          <ArrowDown className="size-4" aria-hidden />
          {t(viewingHistory ? 'backToLatest' : 'newMessages')}
        </Button>
      ) : null}
      <MessageDeleteDialog
        channelId={channelId}
        message={deletingMessage}
        onClose={() => {
          setDeletingMessage(null);
        }}
        onDeleted={(deleted) => {
          if (editingId === deleted.id) {
            editing.close();
          }
        }}
      />
    </div>
  );
}
