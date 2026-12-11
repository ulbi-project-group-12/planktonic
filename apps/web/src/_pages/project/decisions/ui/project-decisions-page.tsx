import { notFound } from 'next/navigation';
import { ProjectKey } from '@app/contracts';
import { ProjectDecisions } from './project-decisions';

interface ProjectDecisionsPageProps {
  params: Promise<{ workspaceSlug: string; projectKey: string }>;
}

/** The project's decisions tab (UL-377). The key segment follows the overview's exact-case rule. */
export async function ProjectDecisionsPage({ params }: ProjectDecisionsPageProps) {
  const { workspaceSlug, projectKey } = await params;
  if (!ProjectKey.safeParse(projectKey).success) notFound();
  return <ProjectDecisions workspaceSlug={workspaceSlug} projectKey={projectKey} />;
}
