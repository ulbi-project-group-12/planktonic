'use client';

import Link from 'next/link';
import { Archive, Hash } from 'lucide-react';
import { useChannel } from '@/entities/channel';
import { useWorkspace } from '@/entities/workspace';
import { hasApiStatus } from '@/shared/api';
import { routes } from '@/shared/config';
import { Button, Skeleton, Typography } from '@/shared/ui';
import { ChannelSettingsDialog } from './channel-settings-dialog';

interface ChannelViewProps {
  workspaceSlug: string;
  channelId: string;
}

const columnClass =
  'mx-auto flex min-h-[calc(100svh-4rem)] w-full max-w-2xl flex-col justify-center gap-4 p-8';

/**
 * Channel page (UL-178, UL-180): the channel's name and description inside the workspace shell;
 * the message feed is a later ticket. The api answers 404 both for a missing channel and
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

  const isArchived = channel.data.archivedAt !== null;

  return (
    <main className={columnClass}>
      <div className="flex flex-col gap-2">
        <div className="flex items-center gap-2">
          <Hash className="size-6 shrink-0 text-fg-muted" aria-hidden />
          {/* Name and description are free text: a long word must wrap, not widen the page. */}
          <Typography as="h1" size="h3" className="wrap-anywhere">
            {channel.data.name}
          </Typography>
          {isArchived ? (
            <span className="inline-flex items-center gap-1 rounded-full border border-line bg-sunken px-2 py-0.5 text-caption text-fg-muted">
              <Archive className="size-3.5" aria-hidden />
              Архив
            </span>
          ) : null}
        </div>
        <Typography size="caption" color="text-secondary">
          В пространстве {workspace.data?.name ?? workspaceSlug}
        </Typography>
      </div>
      <Typography
        as="p"
        color={channel.data.description ? undefined : 'text-secondary'}
        className="wrap-anywhere whitespace-pre-wrap"
      >
        {channel.data.description || 'Описания нет'}
      </Typography>
      {channel.data.canManageChannel && !isArchived ? (
        <ChannelSettingsDialog
          workspaceSlug={workspaceSlug}
          channelId={channelId}
          initialValues={{
            name: channel.data.name,
            description: channel.data.description,
          }}
        />
      ) : null}
    </main>
  );
}
