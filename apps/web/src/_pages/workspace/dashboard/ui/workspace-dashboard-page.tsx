import { WorkspaceOverview } from './workspace-overview';

interface WorkspaceDashboardPageProps {
  params: Promise<{ workspaceSlug: string }>;
}

export async function WorkspaceDashboardPage({ params }: WorkspaceDashboardPageProps) {
  const { workspaceSlug } = await params;
  return <WorkspaceOverview key={workspaceSlug} workspaceSlug={workspaceSlug} />;
}
