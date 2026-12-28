'use client';

import { useTranslations } from 'next-intl';
import { useMemo } from 'react';
import type { MessageTask } from '@app/contracts';
import { useProjects } from '@/entities/project';
import { CreateTaskWindow } from '@/entities/task';
import { isApiError, useApiErrorText } from '@/shared/api';
import { Alert, Select } from '@/shared/ui';
import { taskDraftFromMessage } from '../model/source-text';

interface CreateTaskFromMessageDialogProps {
  workspaceSlug: string;
  /** The message the task is created from; its text prefills the form. */
  sourceMessage: { id: string; body: string };
  /**
   * The key of the channel's project, `null` for a DM or a group: the selector then opens
   * without a prefill and the project is one more deliberate choice.
   */
  channelProjectKey: string | null;
  isShown: boolean;
  onClose: () => void;
  /**
   * Called with the plaque data once the task exists (UL-284) — even when the dialog was closed
   * while the request was in flight, exactly like the toast: the feed cache can then show the
   * plaque at once instead of after a reload.
   */
  onCreated?: (task: MessageTask) => void;
}

/**
 * The «create task from message» window (UL-283). The project selector is limited to projects
 * where the user may create tasks (`canCreateChannel` marks project membership, the same
 * population `project.task.write` accepts), so a submitted project never turns into a 403 on
 * purpose; a membership change after the page loaded still surfaces as the server error.
 * The reader stays in the channel: success is a toast with the task link, not a navigation.
 */
export function CreateTaskFromMessageDialog({
  workspaceSlug,
  sourceMessage,
  channelProjectKey,
  isShown,
  onClose,
  onCreated,
}: CreateTaskFromMessageDialogProps) {
  const t = useTranslations('task');
  const tCommon = useTranslations('common');
  const errorText = useApiErrorText();
  const projects = useProjects(workspaceSlug);
  const writableProjects = (projects.data ?? []).filter((project) => project.canCreateChannel);
  const draft = useMemo(
    () => ({ ...taskDraftFromMessage(sourceMessage.body), projectKey: channelProjectKey ?? '' }),
    [sourceMessage.body, channelProjectKey],
  );

  return (
    <CreateTaskWindow
      workspaceSlug={workspaceSlug}
      attemptId={sourceMessage.id}
      title={t('fromMessage.title')}
      draft={draft}
      sourceMessageId={sourceMessage.id}
      keptHint={t('fromMessage.kept')}
      isShown={isShown}
      onClose={onClose}
      onCreated={({ key, title, status }, projectKey) => {
        onCreated?.({ key, projectKey, title, status });
      }}
      projectSelect={{
        isBlocked: writableProjects.length === 0,
        notice: projects.isError ? (
          <Alert
            palette="danger"
            title={t('fromMessage.projectsFailed')}
            description={
              isApiError(projects.error) ? errorText(projects.error) : tCommon('errors.network')
            }
          />
        ) : projects.isSuccess && writableProjects.length === 0 ? (
          <Alert palette="info" title={t('fromMessage.noProjects')} />
        ) : null,
        render: ({ value, onChange, isDisabled }) => (
          <Select
            id="create-task-from-message-project"
            aria-label={t('fromMessage.project')}
            options={writableProjects.map((project) => ({
              value: project.key,
              label: `${project.key} — ${project.name}`,
            }))}
            value={value ? [value] : []}
            onValueChange={([chosen = '']) => {
              onChange(chosen);
            }}
            placeholder={
              projects.isPending
                ? t('fromMessage.loadingProjects')
                : t('fromMessage.projectPlaceholder')
            }
            disabled={isDisabled || projects.isPending || writableProjects.length === 0}
          />
        ),
      }}
    />
  );
}
