'use client';

import { useState } from 'react';
import { useInviteList } from '@/shared/api';
import { Alert, Badge, Skeleton, Typography } from '@/shared/ui';
import { ActiveInvitesTable } from './active-invites-table';

interface ActiveInvitesSectionProps {
  workspaceSlug: string;
}

export function ActiveInvitesSection({ workspaceSlug }: ActiveInvitesSectionProps) {
  const invites = useInviteList(workspaceSlug);
  const [actionError, setActionError] = useState<string>();
  const [now] = useState(() => new Date());
  const activeCount = invites.isSuccess ? invites.data.length : 0;

  return (
    <section className="flex flex-col gap-4" aria-labelledby="active-invites-heading">
      <div className="flex flex-col gap-1">
        <div className="flex items-center gap-2">
          <Typography as="h2" size="h4" id="active-invites-heading">
            Активные приглашения
          </Typography>
          {activeCount > 0 ? (
            <Badge count={activeCount} variant="muted" className="text-body-xs" />
          ) : null}
        </div>
        <Typography as="p" size="body-s" color="text-secondary">
          Одноразовые ссылки, по которым ещё можно войти в пространство. Саму ссылку после создания
          показать нельзя: сервер хранит только её хэш.
        </Typography>
      </div>

      {invites.isPending ? (
        <div className="flex flex-col gap-3" role="status" aria-label="Загрузка приглашений">
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-10 w-full" />
        </div>
      ) : invites.isError ? (
        <Alert
          palette="danger"
          title="Не удалось загрузить приглашения"
          description="Проверьте подключение и попробуйте ещё раз."
          action={{
            label: 'Повторить',
            onClick: () => {
              void invites.refetch();
            },
          }}
        />
      ) : (
        <>
          {actionError ? (
            <Alert
              palette="danger"
              title="Не удалось отозвать приглашение"
              description={actionError}
            />
          ) : null}
          <ActiveInvitesTable
            invites={invites.data}
            workspaceSlug={workspaceSlug}
            now={now}
            onError={setActionError}
          />
        </>
      )}
    </section>
  );
}
