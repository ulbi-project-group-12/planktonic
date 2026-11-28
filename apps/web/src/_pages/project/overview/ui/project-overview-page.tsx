import { notFound } from 'next/navigation';
import { ProjectKey } from '@app/contracts';
import { ProjectOverview } from './project-overview';

interface ProjectOverviewPageProps {
  params: Promise<{ workspaceSlug: string; projectKey: string }>;
}

/**
 * Project page (UL-219). The key segment must be a valid ProjectKey — no case
 * normalization: `projects/web` is a 404, not `projects/WEB`. The workspace slug is
 * already validated by the workspace layout upstream.
 */
export async function ProjectOverviewPage({ params }: ProjectOverviewPageProps) {
  const { workspaceSlug, projectKey } = await params;
  if (!ProjectKey.safeParse(projectKey).success) notFound();
  return <ProjectOverview workspaceSlug={workspaceSlug} projectKey={projectKey} />;
}
