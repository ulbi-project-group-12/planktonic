'use client';

import { useTranslations } from 'next-intl';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowDown } from 'lucide-react';
import { MessageRow } from '@/entities/message';
import { useWorkspaceMembers } from '@/entities/workspace';
import { useApiErrorText, useAuthMe } from '@/shared/api';
import { Button, Skeleton, Typography } from '@/shared/ui';
import {
  type FeedRow,
  type OutgoingMessage,
  type SendAnnouncement,
  sendAnnouncement,
  useChannelMessages,
  useLiveChannelMessages,
  useSendMessage,
} from '../model/messages';

interface ChannelMessagesProps {
  workspaceSlug: string;
  channelId: string;
  /**
   * Changes each time this user submits a message from the composer: the feed then follows to the
   * newest end even if the user had scrolled up, so the sender lands on their optimistic row.
   */
  sendCount?: number;
}

/** How close to the end (px) still counts as "reading the newest messages". */
const AT_BOTTOM_SLACK_PX = 48;

function isAtBottom(list: HTMLElement): boolean {
  return list.scrollHeight - list.scrollTop - list.clientHeight <= AT_BOTTOM_SLACK_PX;
}

function failureText(
  t: ReturnType<typeof useTranslations<'chat.feed'>>,
  errorText: ReturnType<typeof useApiErrorText>,
  failure: Extract<FeedRow, { status: 'failed' }>['failure'],
): string {
  const reason = failure.code
    ? errorText({ code: failure.code, params: failure.params, message: failure.message })
    : t(`failure.${failure.reason}`);
  return failure.status === undefined
    ? reason
    : t('failure.withStatus', { reason, status: String(failure.status) });
}

function announcementText(
  t: ReturnType<typeof useTranslations<'chat.feed'>>,
  errorText: ReturnType<typeof useApiErrorText>,
  announcement: SendAnnouncement,
): string {
  if (announcement.kind !== 'failed') return t(`announce.${announcement.kind}`);
  const reason = failureText(t, errorText, announcement.failure);
  return announcement.failure.retryable
    ? t('announce.failedRetryable', { reason })
    : t('announce.failedFinal', { reason });
}

/** The newest fifty messages of the open channel plus any outgoing rows, oldest first. */
export function ChannelMessages({ workspaceSlug, channelId, sendCount = 0 }: ChannelMessagesProps) {
  const t = useTranslations('chat.feed');
  const tCommon = useTranslations('common.actions');
  const errorText = useApiErrorText();
  const messages = useChannelMessages(channelId);
  useLiveChannelMessages(channelId);
  const send = useSendMessage(channelId);
  const members = useWorkspaceMembers(workspaceSlug);
  const me = useAuthMe();
  const listRef = useRef<HTMLOListElement>(null);

  const page = messages.data;
  const confirmed = useMemo(() => page?.messages ?? [], [page]);
  const outgoing = useMemo(() => page?.outgoing ?? [], [page]);
  const rows = useMemo(() => buildChannelRows(confirmed, outgoing), [confirmed, outgoing]);
  const newestId = rows.at(-1)?.key;

  // Screen-reader announcements derived from outgoing changes, so a late failure after delivery
  // is never announced and a confirmed failed row is announced as sent.
  const prevOutgoingRef = useRef<readonly OutgoingMessage[]>([]);
  const [announcement, setAnnouncement] = useState<{ value: SendAnnouncement | null; id: number }>({
    value: null,
    id: 0,
  });
  useEffect(() => {
    const next = sendAnnouncement(prevOutgoingRef.current, outgoing, confirmed);
    if (next) {
      setAnnouncement((current) => ({ value: next, id: current.id + 1 }));
    }
    prevOutgoingRef.current = outgoing;
  }, [outgoing, confirmed]);

  // Whether the reader was at the newest end before the latest change. Updated on scroll, so it
  // describes the position the user chose, not the one a new message pushed the content to.
  const atBottomRef = useRef(true);
  const seenSendCountRef = useRef(sendCount);
  // The channel whose newest messages arrived while the reader was further up. Keyed by channel,
  // so switching channels never carries the button over.
  const [unseenIn, setUnseenIn] = useState<string | null>(null);
  const hasUnseen = unseenIn === channelId;

  const memberNames = useMemo(
    () => new Map((members.data ?? []).map((member) => [member.userId, member.name])),
    [members.data],
  );
  const ownName = me.data?.name ?? t('unknownAuthor');

  // DOM only: the scroll event that follows clears the button (`onScroll`).
  const scrollToNewest = () => {
    const list = listRef.current;
    if (list) list.scrollTop = list.scrollHeight;
    atBottomRef.current = true;
  };

  // The feed opens on its newest end: on a channel switch, and after an error, when the list
  // mounts anew (scrolled to the top) with the same newest message.
  useEffect(() => {
    scrollToNewest();
  }, [channelId, messages.isError]);

  // A new newest row (live, or one's own optimistic row) follows the reader only while they are at
  // the end, or when they have just sent it. Someone reading older messages keeps their place and
  // gets a "new messages" button instead.
  useEffect(() => {
    const justSent = seenSendCountRef.current !== sendCount;
    seenSendCountRef.current = sendCount;
    if (newestId === undefined) return;
    if (atBottomRef.current || justSent) {
      scrollToNewest();
    } else {
      setUnseenIn(channelId);
    }
  }, [channelId, newestId, sendCount]);

  if (messages.isPending && rows.length === 0) {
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

  if (messages.isError && rows.length === 0) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-start justify-center gap-3">
        <Typography color="text-secondary">{t('loadFailed')}</Typography>
        <Button
          type="button"
          variant="secondary"
          loading={messages.isFetching}
          onClick={() => void messages.refetch()}
        >
          {t('retryLoad')}
        </Button>
      </div>
    );
  }

  if (rows.length === 0) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 text-center">
        <Typography weight="700">{t('emptyTitle')}</Typography>
        <Typography color="text-secondary">{t('emptyHint')}</Typography>
      </div>
    );
  }

  const feedError = messages.isError && rows.length > 0;

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      {feedError ? (
        <div className="flex shrink-0 flex-col items-start gap-2 border-b border-line px-2 py-2">
          <Typography color="text-secondary">{t('loadFailed')}</Typography>
          <Button
            type="button"
            variant="secondary"
            size="s"
            loading={messages.isFetching}
            onClick={() => void messages.refetch()}
          >
            {t('retryLoad')}
          </Button>
        </div>
      ) : null}
      <p role="status" aria-label={t('sendStatus')} className="sr-only">
        {announcement.value ? (
          <span key={announcement.id}>{announcementText(t, errorText, announcement.value)}</span>
        ) : null}
      </p>
      <ol
        ref={listRef}
        aria-label={t('label')}
        className="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto py-2"
        onScroll={(event) => {
          atBottomRef.current = isAtBottom(event.currentTarget);
          if (atBottomRef.current) setUnseenIn(null);
        }}
      >
        {rows.map((row) => (
          <li key={row.key}>
            {renderRow(
              row,
              memberNames,
              ownName,
              me.data?.id,
              send,
              channelId,
              t,
              tCommon,
              errorText,
            )}
          </li>
        ))}
      </ol>
      {hasUnseen ? (
        <Button
          type="button"
          size="s"
          className="absolute bottom-3 left-1/2 -translate-x-1/2 shadow-md"
          onClick={() => {
            scrollToNewest();
            setUnseenIn(null);
          }}
        >
          <ArrowDown className="size-4" aria-hidden />
          {t('newMessages')}
        </Button>
      ) : null}
    </div>
  );
}

function buildChannelRows(
  confirmed: readonly Extract<FeedRow, { status: 'confirmed' }>['message'][],
  outgoing: readonly OutgoingMessage[],
): FeedRow[] {
  const rows: FeedRow[] = confirmed.map((message) => ({
    status: 'confirmed',
    key: message.id,
    message,
  }));
  for (const row of outgoing) {
    if (row.status === 'pending') {
      rows.push({ ...row, status: 'pending', key: `unsent:${row.clientMsgId}` });
    } else {
      rows.push({ ...row, status: 'failed', key: `unsent:${row.clientMsgId}` });
    }
  }
  return rows;
}

function renderRow(
  row: FeedRow,
  memberNames: Map<string, string>,
  ownName: string,
  ownUserId: string | undefined,
  send: ReturnType<typeof useSendMessage>,
  channelId: string,
  t: ReturnType<typeof useTranslations<'chat.feed'>>,
  tCommon: ReturnType<typeof useTranslations<'common.actions'>>,
  errorText: ReturnType<typeof useApiErrorText>,
) {
  if (row.status === 'confirmed') {
    const message = row.message;
    return (
      <MessageRow
        message={message}
        authorName={memberNames.get(message.authorId) ?? t('unknownAuthor')}
        isOwnMessage={message.authorId === ownUserId}
      />
    );
  }

  const message = {
    id: row.key,
    body: row.body,
    createdAt: new Date(row.createdAt).toISOString(),
  };

  if (row.status === 'pending') {
    return (
      <MessageRow
        message={message}
        authorName={ownName}
        isOwnMessage
        timeAccessories={
          <Typography as="span" size="caption" color="text-muted">
            {t('sending')}
          </Typography>
        }
      />
    );
  }

  const reason = failureText(t, errorText, row.failure);
  return (
    <MessageRow
      message={message}
      authorName={ownName}
      isOwnMessage
      timeAccessories={
        <Typography as="span" size="caption" color="danger" role="alert">
          {t('notSent', { reason })}
        </Typography>
      }
    >
      {row.failure.retryable ? (
        <div className="flex items-center gap-2">
          <Button
            type="button"
            variant="secondary"
            size="s"
            onClick={() => {
              send.mutate({ channelId, data: { clientMsgId: row.clientMsgId, body: row.body } });
            }}
          >
            {tCommon('retry')}
          </Button>
        </div>
      ) : (
        <Typography as="span" size="caption" color="text-muted">
          {t('retryWontHelp')}
        </Typography>
      )}
    </MessageRow>
  );
}
