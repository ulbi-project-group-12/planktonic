import { notFound } from 'next/navigation';
import { ProjectKey } from '@app/contracts';
import { ProjectTasks } from './project-tasks';

interface ProjectTasksPageProps {
  params: Promise<{ workspaceSlug: string; projectKey: string }>;
}

/** Project task list (UL-275). The key segment follows the project overview's exact-case rule. */
export async function ProjectTasksPage({ params }: ProjectTasksPageProps) {
  const { workspaceSlug, projectKey } = await params;
  if (!ProjectKey.safeParse(projectKey).success) notFound();
  return <ProjectTasks workspaceSlug={workspaceSlug} projectKey={projectKey} />;
}
