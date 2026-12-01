'use client';

import Link from 'next/link';
import { Hash, Lock } from 'lucide-react';
import { useChannel } from '@/entities/channel';
import { useWorkspace } from '@/entities/workspace';
import { hasApiStatus } from '@/shared/api';
import { routes } from '@/shared/config';
import { Button, Skeleton, Typography } from '@/shared/ui';
import { ChannelMembers } from './channel-members';
import { ChannelMessages } from './channel-messages';
import { MessageComposer } from './message-composer';

interface ChannelViewProps {
  workspaceSlug: string;
  channelId: string;
}

const columnClass =
  'mx-auto flex min-h-[calc(100svh-4rem)] w-full max-w-2xl flex-col justify-center gap-4 p-8';
const chatColumnClass =
  'mx-auto flex h-[calc(100svh-4rem)] w-full max-w-3xl flex-col gap-3 px-4 py-4 desktop-s:px-8';

/**
 * Channel page (UL-178/UL-183): the channel header, its newest messages and the temporary
 * one-line composer. The api answers 404 both for a missing channel and
 * for one the caller may not read — the page shows a single "not found or no access"
 * state, so it does not leak which of the two it was. Other failures offer a retry.
 */
export function ChannelView({ workspaceSlug, channelId }: ChannelViewProps) {
  const channel = useChannel(workspaceSlug, channelId);
  const workspace = useWorkspace(workspaceSlug);

  if (channel.isPending) {
    return (
      <main className={columnClass} role="status" aria-label="Загружаем канал">
        <Skeleton className="h-8 w-64" />
        <Skeleton className="h-5 w-48" />
        <Skeleton className="h-20 w-full" />
      </main>
    );
  }

  if (channel.isError) {
    const denied = hasApiStatus(channel.error, 404);
    return (
      <main className={columnClass}>
        <Typography as="h1" size="h3">
          {denied ? 'Канал не найден или нет доступа' : 'Не удалось загрузить канал'}
        </Typography>
        <Typography color="text-secondary">
          {denied
            ? 'Канал был удалён, вас не добавили в проект или адрес неверный.'
            : 'Сервер ответил ошибкой. Попробуйте ещё раз чуть позже.'}
        </Typography>
        {denied ? (
          <Link
            href={routes.workspace(workspaceSlug)}
            className="w-fit text-brand-text hover:underline"
          >
            К пространству
          </Link>
        ) : (
          <Button
            type="button"
            variant="secondary"
            className="w-fit"
            loading={channel.isFetching}
            onClick={() => void channel.refetch()}
          >
            Повторить
          </Button>
        )}
      </main>
    );
  }

  const isPrivate = channel.data.type === 'PRIVATE';
  const Icon = isPrivate ? Lock : Hash;

  return (
    <main className={chatColumnClass}>
      <header className="flex shrink-0 flex-col gap-1">
        <div className="flex items-center gap-2">
          <Icon className="size-6 shrink-0 text-fg-muted" aria-hidden />
          {/* Name and description are free text: a long word must wrap, not widen the page. */}
          <Typography as="h1" size="h3" className="wrap-anywhere">
            {channel.data.name}
          </Typography>
          {isPrivate ? (
            <div className="ml-auto shrink-0">
              <ChannelMembers key={channelId} workspaceSlug={workspaceSlug} channelId={channelId} />
            </div>
          ) : null}
        </div>
        <Typography size="caption" color="text-secondary">
          В пространстве {workspace.data?.name ?? workspaceSlug}
        </Typography>
        {channel.data.description ? (
          <Typography
            as="p"
            size="caption"
            color="text-secondary"
            className="wrap-anywhere line-clamp-2"
          >
            {channel.data.description}
          </Typography>
        ) : null}
      </header>
      <ChannelMessages workspaceSlug={workspaceSlug} channelId={channelId} />
      <MessageComposer channelId={channelId} />
    </main>
  );
}
