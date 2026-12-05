import { useTranslations } from 'next-intl';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowDown, Pencil } from 'lucide-react';
import { MessageRow } from '@/entities/message';
import { useWorkspaceMembers } from '@/entities/workspace';
import { useAuthMe } from '@/shared/api';
import { Button, Skeleton, Typography } from '@/shared/ui';
import { useChannelMessages, useLiveChannelMessages } from '../model/messages';
import { MessageEditor } from './message-editor';

interface ChannelMessagesProps {
  workspaceSlug: string;
  channelId: string;
  /**
   * Changes each time this user sends a message from the composer: the feed then follows to the
   * newest end even if the user had scrolled up, so the sender lands on what they just posted.
   */
  sentCount?: number;
}

/** How close to the end (px) still counts as "reading the newest messages". */
const AT_BOTTOM_SLACK_PX = 48;

function isAtBottom(list: HTMLElement): boolean {
  return list.scrollHeight - list.scrollTop - list.clientHeight <= AT_BOTTOM_SLACK_PX;
}

/** The newest fifty messages of the open channel, oldest first, with author and time. */
export function ChannelMessages({ workspaceSlug, channelId, sentCount = 0 }: ChannelMessagesProps) {
  const t = useTranslations('chat.feed');
  const tCommon = useTranslations('common.actions');
  const messages = useChannelMessages(channelId);
  useLiveChannelMessages(channelId);
  const members = useWorkspaceMembers(workspaceSlug);
  const me = useAuthMe();
  const listRef = useRef<HTMLOListElement>(null);
  const newestId = messages.data?.messages.at(-1)?.id;
  // Whether the reader was at the newest end before the latest change. Updated on scroll, so it
  // describes the position the user chose, not the one a new message pushed the content to.
  const atBottomRef = useRef(true);
  const seenSentCountRef = useRef(sentCount);
  // The channel whose newest messages arrived while the reader was further up. Keyed by channel,
  // so switching channels never carries the button over.
  const [unseenIn, setUnseenIn] = useState<string | null>(null);
  const hasUnseen = unseenIn === channelId;
  // The draft of the message currently being edited inline: the text typed so far and the version
  // it is based on. It lives here, not in the editor, so a remount (the message dropping off the
  // 50-row page, or the feed passing through its error state) keeps what the user typed.
  // Switching channels clears it.
  const [editingDraft, setEditingDraft] = useState<{
    messageId: string;
    seq: string;
    text: string;
    version: number;
  } | null>(null);

  const memberNames = useMemo(
    () => new Map((members.data ?? []).map((member) => [member.userId, member.name])),
    [members.data],
  );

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

  // Opening another channel cancels any inline edit; the edited message lives in the cache.
  useEffect(() => {
    // eslint-disable-next-line @eslint-react/set-state-in-effect -- resetting this local UI state on channel switch is intentional and avoids stale editor state.
    setEditingDraft(null);
  }, [channelId]);

  // A new newest message (live, or one's own) follows the reader only while they are at the end,
  // or when they have just sent it (also once the page is full: 50 rows stay 50). Someone reading
  // older messages keeps their place and gets a "new messages" button instead. A background
  // refetch with nothing new changes nothing.
  useEffect(() => {
    const justSent = seenSentCountRef.current !== sentCount;
    seenSentCountRef.current = sentCount;
    if (newestId === undefined) return;
    if (atBottomRef.current || justSent) {
      scrollToNewest();
    } else {
      setUnseenIn(channelId);
    }
  }, [channelId, newestId, sentCount]);

  const renderEditor = (draft: NonNullable<typeof editingDraft>) => (
    <MessageEditor
      channelId={channelId}
      messageId={draft.messageId}
      seq={draft.seq}
      text={draft.text}
      version={draft.version}
      onTextChange={(text) => {
        setEditingDraft((current) =>
          current?.messageId === draft.messageId ? { ...current, text } : current,
        );
      }}
      onRebase={(version) => {
        setEditingDraft((current) =>
          current?.messageId === draft.messageId ? { ...current, version } : current,
        );
      }}
      onSaved={() => {
        setEditingDraft(null);
      }}
      onCancel={() => {
        setEditingDraft(null);
      }}
    />
  );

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

  if (messages.isError) {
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
      <ol
        ref={listRef}
        aria-label={t('label')}
        className="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto py-2"
        onScroll={(event) => {
          atBottomRef.current = isAtBottom(event.currentTarget);
          if (atBottomRef.current) setUnseenIn(null);
        }}
      >
        {messages.data.messages.map((message) => (
          <li key={message.id}>
            {editingDraft?.messageId === message.id ? (
              renderEditor(editingDraft)
            ) : (
              <MessageRow
                message={message}
                authorName={memberNames.get(message.authorId) ?? t('unknownAuthor')}
                isOwnMessage={message.authorId === me.data?.id}
                actions={[
                  {
                    id: 'edit',
                    label: t('editAction'),
                    icon: <Pencil className="size-3.5 text-fg-muted" />,
                    visible: ({ isOwnMessage }) => isOwnMessage,
                    onSelect: () => {
                      setEditingDraft({
                        messageId: message.id,
                        seq: message.seq,
                        text: message.body,
                        version: message.version,
                      });
                    },
                  },
                ]}
                timeAccessories={
                  message.editedAt !== null ? (
                    <Typography as="span" size="caption" color="text-muted">
                      {t('edited')}
                    </Typography>
                  ) : null
                }
              />
            )}
          </li>
        ))}
        {editingDraft &&
        !messages.data.messages.some((message) => message.id === editingDraft.messageId) ? (
          <li key={editingDraft.messageId}>{renderEditor(editingDraft)}</li>
        ) : null}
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
