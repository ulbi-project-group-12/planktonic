'use client';

import { GROUP_CONVERSATION_MAX_OTHER_PARTICIPANTS } from '@app/contracts';
import { Plus } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { useState } from 'react';
import { useCreateGroupConversation } from '@/entities/channel';
import { useWorkspaceMembers } from '@/entities/workspace';
import { useAuthMe } from '@/shared/api';
import { routes } from '@/shared/config';
import { Alert, Button, Checkbox, Modal, Spinner, Typography } from '@/shared/ui';

export function CreateGroupConversation({ workspaceSlug }: { workspaceSlug: string }) {
  const t = useTranslations('channel.groupCreate');
  const tCommon = useTranslations('common.actions');
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [selection, setSelection] = useState<string[]>([]);
  const me = useAuthMe({ query: { enabled: open } });
  const members = useWorkspaceMembers(workspaceSlug, open);
  const create = useCreateGroupConversation(workspaceSlug);
  const creatorId = me.data?.id;
  const candidates = creatorId
    ? (members.data ?? []).filter(({ userId }) => userId !== creatorId)
    : [];
  const selectedIds = candidates
    .filter(({ userId }) => selection.includes(userId))
    .map(({ userId }) => userId);
  const peopleFailed = members.isError || me.isError;
  const selectionValid =
    selectedIds.length >= 2 && selectedIds.length <= GROUP_CONVERSATION_MAX_OTHER_PARTICIPANTS;

  function close() {
    if (create.isPending) return;
    setOpen(false);
    setSelection([]);
    create.reset();
  }

  return (
    <>
      <Button
        type="button"
        variant="subtle"
        size="icon"
        className="size-8 desktop-s:size-8"
        aria-label={t('button')}
        title={t('button')}
        onClick={() => {
          setOpen(true);
        }}
      >
        <Plus className="size-4" aria-hidden />
      </Button>
      <Modal
        isShown={open}
        title={t('title')}
        onClose={close}
        primaryAction={{
          label: create.isPending ? t('creating') : t('create'),
          disabled: create.isPending || peopleFailed || !selectionValid,
          onClick: () => {
            if (create.isPending || peopleFailed || !selectionValid) return;
            const pathname = window.location.pathname;
            create.mutate(
              { userIds: selectedIds },
              {
                onSuccess: ({ channelId }) => {
                  setOpen(false);
                  setSelection([]);
                  if (window.location.pathname === pathname) {
                    router.push(routes.channel(workspaceSlug, channelId));
                  }
                },
              },
            );
          },
        }}
        secondaryAction={{ label: tCommon('cancel'), disabled: create.isPending, onClick: close }}
      >
        <div className="flex flex-col gap-3" aria-busy={create.isPending}>
          <Typography as="p">
            {t('hint', { max: GROUP_CONVERSATION_MAX_OTHER_PARTICIPANTS })}
          </Typography>
          {peopleFailed ? (
            <Alert palette="danger" title={t('peopleFailed')} />
          ) : members.isPending || me.isPending ? (
            <Spinner size="s" />
          ) : (
            <ul className="flex max-h-64 flex-col gap-3 overflow-y-auto p-1">
              {candidates.map(({ userId, name }) => (
                <li key={userId}>
                  <Checkbox
                    label={name}
                    checked={selection.includes(userId)}
                    disabled={create.isPending}
                    onCheckedChange={(checked) => {
                      setSelection((current) =>
                        checked ? [...current, userId] : current.filter((id) => id !== userId),
                      );
                    }}
                  />
                </li>
              ))}
            </ul>
          )}
          {create.isError ? <Alert palette="danger" title={t('failed')} /> : null}
        </div>
      </Modal>
    </>
  );
}
