import { notFound } from 'next/navigation';
import { ProjectKey, TASK_KEY_PATTERN } from '@app/contracts';
import { TaskView } from './task-view';

interface TaskPageProps {
  params: Promise<{ workspaceSlug: string; projectKey: string; taskKey: string }>;
}

/**
 * Task page (UL-276). Both key segments follow the exact-case rule: `web-12` is a 404, not
 * `WEB-12` — the address is the composite key as the api issued it. The workspace slug is
 * already validated by the workspace layout upstream.
 */
export async function TaskPage({ params }: TaskPageProps) {
  const { workspaceSlug, projectKey, taskKey } = await params;
  if (!ProjectKey.safeParse(projectKey).success) notFound();
  if (!TASK_KEY_PATTERN.test(taskKey)) notFound();
  // `/projects/WEB/tasks/PL-12` names a task of another project: no such task lives here, so it is
  // the same 404 the api gives, without the round trip.
  if (!taskKey.startsWith(`${projectKey}-`)) notFound();
  return <TaskView workspaceSlug={workspaceSlug} projectKey={projectKey} taskKey={taskKey} />;
}
