import { notFound } from 'next/navigation';
import { ProjectKey } from '@app/contracts';
import { StandupSettings } from './standup-settings';

interface ProjectStandupsPageProps {
  params: Promise<{ workspaceSlug: string; projectKey: string }>;
}

/** Standup settings of a project (UL-370). The key segment follows the overview's exact-case rule. */
export async function ProjectStandupsPage({ params }: ProjectStandupsPageProps) {
  const { workspaceSlug, projectKey } = await params;
  if (!ProjectKey.safeParse(projectKey).success) notFound();
  return <StandupSettings workspaceSlug={workspaceSlug} projectKey={projectKey} />;
}
