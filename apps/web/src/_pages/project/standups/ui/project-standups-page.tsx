import { notFound } from 'next/navigation';
import { ProjectKey } from '@app/contracts';
import { StandupHistory } from './standup-history';
import { StandupSettings } from './standup-settings';

interface ProjectStandupsPageProps {
  params: Promise<{ workspaceSlug: string; projectKey: string }>;
}

/** Standup settings (UL-370) and day history (UL-375) of a project. The key segment follows the overview's exact-case rule. */
export async function ProjectStandupsPage({ params }: ProjectStandupsPageProps) {
  const { workspaceSlug, projectKey } = await params;
  if (!ProjectKey.safeParse(projectKey).success) notFound();
  return (
    <StandupSettings workspaceSlug={workspaceSlug} projectKey={projectKey}>
      <StandupHistory workspaceSlug={workspaceSlug} projectKey={projectKey} />
    </StandupSettings>
  );
}
