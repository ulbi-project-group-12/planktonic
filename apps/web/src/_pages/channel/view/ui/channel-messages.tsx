import { useEffect, useMemo, useRef } from 'react';
import { useWorkspaceMembers } from '@/entities/workspace';
import { Button, Skeleton, Typography } from '@/shared/ui';
import { formatMessageTime } from '../model/message-time';
import { useChannelMessages } from '../model/messages';

interface ChannelMessagesProps {
  workspaceSlug: string;
  channelId: string;
}

/** The newest fifty messages of the open channel, oldest first, with author and time. */
export function ChannelMessages({ workspaceSlug, channelId }: ChannelMessagesProps) {
  const messages = useChannelMessages(channelId);
  const members = useWorkspaceMembers(workspaceSlug);
  const listRef = useRef<HTMLOListElement>(null);
  const count = messages.data?.messages.length ?? 0;

  const memberNames = useMemo(
    () => new Map((members.data ?? []).map((member) => [member.userId, member.name])),
    [members.data],
  );

  // The simple feed opens on its newest end. The effect runs when the page size changes, so the
  // sender lands on the message they just posted too; a same-sized background refetch keeps the scroll.
  useEffect(() => {
    const list = listRef.current;
    if (list) list.scrollTop = list.scrollHeight;
  }, [channelId, count]);

  if (messages.isPending) {
    return (
      <div
        role="status"
        aria-label="Загружаем сообщения"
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
        <Typography color="text-secondary">Не удалось загрузить сообщения.</Typography>
        <Button
          type="button"
          variant="secondary"
          loading={messages.isFetching}
          onClick={() => void messages.refetch()}
        >
          Повторить
        </Button>
      </div>
    );
  }

  if (messages.data.messages.length === 0) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 text-center">
        <Typography weight="700">В канале пока нет сообщений</Typography>
        <Typography color="text-secondary">Напишите первое сообщение ниже.</Typography>
      </div>
    );
  }

  return (
    <ol
      ref={listRef}
      aria-label="Сообщения канала"
      className="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto py-2"
    >
      {messages.data.messages.map((message) => (
        <li key={message.id} className="rounded-button px-3 py-2 hover:bg-sunken">
          <div className="flex flex-wrap items-baseline gap-x-2">
            <Typography weight="700" className="wrap-anywhere">
              {memberNames.get(message.authorId) ?? 'Участник'}
            </Typography>
            <Typography as="span" size="caption" color="text-muted">
              <time dateTime={message.createdAt}>{formatMessageTime(message.createdAt)}</time>
            </Typography>
          </div>
          <Typography as="p" size="body-s" className="wrap-anywhere whitespace-pre-wrap">
            {message.body}
          </Typography>
        </li>
      ))}
    </ol>
  );
}
