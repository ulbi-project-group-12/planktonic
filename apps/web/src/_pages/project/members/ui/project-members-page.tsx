import { ProjectKey } from '@app/contracts';
import { notFound } from 'next/navigation';
import { ProjectMembersSection } from './project-members-section';

interface ProjectMembersPageProps {
  params: Promise<{ workspaceSlug: string; projectKey: string }>;
}

/** Project members screen (UL-573); like the overview, a lowercase/invalid key is a 404. */
export async function ProjectMembersPage({ params }: ProjectMembersPageProps) {
  const { workspaceSlug, projectKey } = await params;
  if (!ProjectKey.safeParse(projectKey).success) notFound();
  return <ProjectMembersSection workspaceSlug={workspaceSlug} projectKey={projectKey} />;
}
