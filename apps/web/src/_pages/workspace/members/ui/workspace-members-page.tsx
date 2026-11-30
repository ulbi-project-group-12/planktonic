import { Typography } from '@/shared/ui/typography';
import { WorkspaceInviteManagement } from '@/widgets/invite-member';
import { WorkspaceMembersSection } from './workspace-members-section';

interface WorkspaceMembersPageProps {
  params: Promise<{ workspaceSlug: string }>;
}

export async function WorkspaceMembersPage({ params }: WorkspaceMembersPageProps) {
  const { workspaceSlug } = await params;

  return (
    <main className="mx-auto flex min-h-[calc(100svh-4rem)] w-full max-w-3xl flex-col gap-6 p-6 desktop-s:p-8">
      <div className="flex flex-col gap-1">
        <Typography as="h1" size="h3">
          Участники
        </Typography>
        <Typography as="p" size="body-s" color="text-secondary">
          Роли, приглашения и доступ к пространству
        </Typography>
      </div>
      <WorkspaceMembersSection workspaceSlug={workspaceSlug} />
      <WorkspaceInviteManagement workspaceSlug={workspaceSlug} />
    </main>
  );
}
