'use client';

import { useId, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Tabs } from '@/shared/ui';
import { TaskHistory } from './history/task-history';

interface TaskActivityProps {
  workspaceSlug: string;
  projectKey: string;
  taskKey: string;
  version: number;
}

/**
 * The tabbed lower part of the task card. History is its first tab (UL-282); comments, files
 * and the branch add theirs to `tabs` and render their panel next to it.
 */
export function TaskActivity({ workspaceSlug, projectKey, taskKey, version }: TaskActivityProps) {
  const t = useTranslations('task');
  const baseId = useId();
  const [tab, setTab] = useState('history');
  const panelId = (value: string) => `${baseId}-panel-${value}`;

  return (
    <section className="flex flex-col gap-4" aria-label={t('activity.title')}>
      <Tabs
        tabs={[{ value: 'history', label: t('history.title'), panelId: panelId('history') }]}
        value={tab}
        onValueChange={(next) => {
          setTab(next);
        }}
      />
      <div
        id={panelId('history')}
        role="tabpanel"
        aria-label={t('history.title')}
        hidden={tab !== 'history'}
      >
        {tab === 'history' ? (
          <TaskHistory
            workspaceSlug={workspaceSlug}
            projectKey={projectKey}
            taskKey={taskKey}
            version={version}
          />
        ) : null}
      </div>
    </section>
  );
}
