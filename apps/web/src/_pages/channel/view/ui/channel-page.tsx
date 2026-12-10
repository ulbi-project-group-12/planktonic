import { ChannelId } from '@app/contracts';
import { notFound } from 'next/navigation';
import { ChannelView } from './channel-view';

interface ChannelPageProps {
  params: Promise<{ workspaceSlug: string; channelId: string }>;
  /** `?message=<id>`: the message to scroll to (a saved message, a task's source; UL-250). */
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}

/**
 * Channel page (UL-178). A channel is addressed by uuid only; anything else is not a channel
 * address and gets a static 404 before any fetch. Access itself is checked by the api —
 * `ChannelView` turns its 404 into the "not found or no access" state.
 */
export async function ChannelPage({ params, searchParams }: ChannelPageProps) {
  const { workspaceSlug, channelId } = await params;
  const { message } = (await searchParams) ?? {};
  // A malformed id is ignored: the channel still opens, at its newest messages.
  const target = ChannelId.safeParse(message);

  if (!ChannelId.safeParse(channelId).success) {
    notFound();
  }

  return (
    <ChannelView
      workspaceSlug={workspaceSlug}
      channelId={channelId}
      targetMessageId={target.success ? target.data.toLowerCase() : undefined}
    />
  );
}
