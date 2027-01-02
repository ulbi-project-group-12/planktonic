'use client';

import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { useState } from 'react';
import { useProjects } from '@/entities/project';
import { TaskStatusChip, useTasks } from '@/entities/task';
import { getSessionStamp, isApiError, useApiErrorText } from '@/shared/api';
import { routes } from '@/shared/config';
import {
  Alert,
  Field,
  Input,
  Modal,
  Select,
  Typography,
  useIsConcealed,
  WaitingNote,
} from '@/shared/ui';
import { toast } from '@/shared/ui/toast';
import { useLinkMessage } from '../model/linked-messages';
import { matchTasks } from '../model/match-tasks';

interface LinkMessageToTaskDialogProps {
  workspaceSlug: string;
  messageId: string;
  /**
   * The key of the channel's project. A DM or a group has none: the user then picks the project
   * first, from the projects they are a member of.
   */
  channelProjectKey: string | null;
  isShown: boolean;
  onClose: () => void;
}

/**
 * «Link to task» from the message menu (UL-287): find a task of the channel's project by key or
 * title and link the message to it. Unlike «create task from message» nothing is posted to the
 * channel and the message gets no plaque; the link shows up in the task card only.
 */
export function LinkMessageToTaskDialog({
  workspaceSlug,
  messageId,
  channelProjectKey,
  isShown,
  onClose,
}: LinkMessageToTaskDialogProps) {
  const t = useTranslations('task.linkMessage');
  const tCommon = useTranslations('common');
  const tComposer = useTranslations('chat.composer');
  // The message is not confirmed since a reconnect (UL-1120).
  const isConcealed = useIsConcealed();
  const errorText = useApiErrorText();
  const router = useRouter();
  const [chosenProjectKey, setChosenProjectKey] = useState(channelProjectKey ?? '');
  const [query, setQuery] = useState('');
  const [error, setError] = useState<string>();
  const [linkingKey, setLinkingKey] = useState<string>();
  // Only a DM or a group needs the project list; a project channel already names its project.
  const projects = useProjects(workspaceSlug);
  const memberProjects = (projects.data ?? []).filter((project) => project.canCreateChannel);
  const projectKey = channelProjectKey ?? chosenProjectKey;
  // Until a DM's project is chosen there is nothing to search: no request for `/projects//tasks`.
  const tasks = useTasks(workspaceSlug, projectKey, { enabled: projectKey !== '' });
  const link = useLinkMessage();
  const matches = tasks.data ? matchTasks(tasks.data, query) : [];

  const onPick = async (taskKey: string) => {
    if (linkingKey !== undefined) return;
    setLinkingKey(taskKey);
    setError(undefined);
    const session = getSessionStamp();
    try {
      await link.mutateAsync({ slug: workspaceSlug, key: projectKey, taskKey, messageId });
      if (session !== getSessionStamp()) return;
      toast({
        title: t('linked', { key: taskKey }),
        action: {
          label: t('openTask'),
          onClick: () => {
            router.push(routes.task(workspaceSlug, projectKey, taskKey));
          },
        },
      });
      onClose();
    } catch (caught) {
      setError(isApiError(caught) ? errorText(caught) : tCommon('errors.network'));
    } finally {
      setLinkingKey(undefined);
    }
  };

  return (
    <Modal isShown={isShown} onClose={onClose} title={t('title')} size="m">
      <div className="flex flex-col gap-4">
        {error ? <Alert palette="danger" title={t('failed')} description={error} /> : null}
        {channelProjectKey === null ? (
          projects.isSuccess && memberProjects.length === 0 ? (
            <Alert palette="info" title={t('noProjects')} />
          ) : (
            <Field label={t('project')}>
              <Select
                id="link-message-project"
                aria-label={t('project')}
                options={memberProjects.map((project) => ({
                  value: project.key,
                  label: `${project.key} — ${project.name}`,
                }))}
                value={chosenProjectKey ? [chosenProjectKey] : []}
                onValueChange={(value) => {
                  setChosenProjectKey(value[0] ?? '');
                  setError(undefined);
                }}
                placeholder={t('projectPlaceholder')}
                disabled={projects.isPending}
              />
            </Field>
          )
        ) : null}
        <WaitingNote isShown={isConcealed}>{tComposer('sendWaitsForPage')}</WaitingNote>
        {projectKey ? (
          <>
            <Field label={t('search')}>
              <Input
                type="search"
                autoFocus
                value={query}
                placeholder={t('searchPlaceholder')}
                onChange={(event) => {
                  setQuery(event.target.value);
                }}
              />
            </Field>
            {tasks.isPending ? (
              <Typography color="text-secondary" role="status">
                {t('loadingTasks')}
              </Typography>
            ) : tasks.isError ? (
              <Alert
                palette="danger"
                title={t('tasksFailed')}
                description={
                  isApiError(tasks.error) ? errorText(tasks.error) : tCommon('errors.network')
                }
              />
            ) : matches.length === 0 ? (
              <Typography color="text-secondary">{t('noMatches')}</Typography>
            ) : (
              <ul className="flex max-h-80 flex-col gap-1 overflow-y-auto" aria-label={t('search')}>
                {matches.map((task) => (
                  <li key={task.id}>
                    <button
                      type="button"
                      className="flex w-full cursor-pointer items-center gap-3 rounded-button px-3 py-2 text-left hover:bg-sunken disabled:cursor-default disabled:opacity-45"
                      disabled={linkingKey !== undefined || isConcealed}
                      aria-busy={linkingKey === task.key}
                      onClick={() => {
                        void onPick(task.key);
                      }}
                    >
                      <Typography as="span" size="caption" className="shrink-0 font-mono">
                        {task.key}
                      </Typography>
                      <Typography as="span" className="min-w-0 flex-1 truncate">
                        {task.title}
                      </Typography>
                      <TaskStatusChip status={task.status} />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </>
        ) : null}
      </div>
    </Modal>
  );
}
