import { ChannelId, WorkspaceSlug } from '@app/contracts';
import { notFound } from 'next/navigation';
import { ChannelInviteAcceptance } from './channel-invite-acceptance';

interface ChannelInvitePageProps {
  params: Promise<{ slug: string; channelId: string; inviteId: string }>;
}

export async function ChannelInvitePage({ params }: ChannelInvitePageProps) {
  const { slug, channelId, inviteId } = await params;
  const workspaceSlug = WorkspaceSlug.safeParse(slug);
  if (
    !workspaceSlug.success ||
    !ChannelId.safeParse(channelId).success ||
    !ChannelId.safeParse(inviteId).success
  ) {
    notFound();
  }

  return (
    <main className="mx-auto flex min-h-svh max-w-lg flex-col justify-center gap-6 p-8">
      <ChannelInviteAcceptance
        slug={workspaceSlug.data}
        channelId={channelId}
        inviteId={inviteId}
      />
    </main>
  );
}
