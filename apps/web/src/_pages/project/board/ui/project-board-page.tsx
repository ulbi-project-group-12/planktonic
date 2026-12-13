import { notFound } from 'next/navigation';
import { ProjectKey } from '@app/contracts';
import { ProjectBoard } from './project-board';

interface ProjectBoardPageProps {
  params: Promise<{ workspaceSlug: string; projectKey: string }>;
}

/** Project board (UL-293). The key segment follows the project overview's exact-case rule. */
export async function ProjectBoardPage({ params }: ProjectBoardPageProps) {
  const { workspaceSlug, projectKey } = await params;
  if (!ProjectKey.safeParse(projectKey).success) notFound();
  return <ProjectBoard workspaceSlug={workspaceSlug} projectKey={projectKey} />;
}
