'use client';

import { useTranslations } from 'next-intl';
import { useMemo } from 'react';
import { CreateTaskWindow } from '@/entities/task';

interface CreateTaskDialogProps {
  workspaceSlug: string;
  projectKey: string;
  isShown: boolean;
  onClose: () => void;
}

/**
 * The create-task window of the project task list (UL-275). The project itself decides who may
 * open it; a 403 here means the membership changed after the page loaded. The server remains
 * authoritative either way.
 */
export function CreateTaskDialog({
  workspaceSlug,
  projectKey,
  isShown,
  onClose,
}: CreateTaskDialogProps) {
  const t = useTranslations('task');
  const draft = useMemo(() => ({ title: '', description: '', projectKey }), [projectKey]);
  return (
    <CreateTaskWindow
      workspaceSlug={workspaceSlug}
      attemptId={`${workspaceSlug}/${projectKey}`}
      title={t('create.title')}
      draft={draft}
      keptHint={t('create.kept', { project: projectKey })}
      isShown={isShown}
      onClose={onClose}
    />
  );
}
