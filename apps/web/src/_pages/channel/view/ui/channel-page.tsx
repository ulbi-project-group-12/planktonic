import { ChannelId } from '@app/contracts';
import { notFound } from 'next/navigation';
import { ChannelView } from './channel-view';

interface ChannelPageProps {
  params: Promise<{ workspaceSlug: string; channelId: string }>;
}

/**
 * Channel page (UL-178). A channel is addressed by uuid only; anything else is not a channel
 * address and gets a static 404 before any fetch. Access itself is checked by the api —
 * `ChannelView` turns its 404 into the "not found or no access" state.
 */
export async function ChannelPage({ params }: ChannelPageProps) {
  const { workspaceSlug, channelId } = await params;

  if (!ChannelId.safeParse(channelId).success) {
    notFound();
  }

  return <ChannelView workspaceSlug={workspaceSlug} channelId={channelId} />;
}
