import { ChannelId, MessageSeq } from '@app/contracts';
import { notFound } from 'next/navigation';
import { isAiPanelEnabled } from '@/shared/config';
import { ChannelView } from './channel-view';

interface ChannelPageProps {
  params: Promise<{ workspaceSlug: string; channelId: string }>;
  /**
   * `?message=<id>`: the message to scroll to (a saved message, a task's source; UL-250). With
   * `?thread=<root id>` it is a reply in that thread, not in the feed (UL-841, `useThreadLink`).
   */
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}

/**
 * Channel page (UL-178). A channel is addressed by uuid only; anything else is not a channel
 * address and gets a static 404 before any fetch. Access itself is checked by the api —
 * `ChannelView` turns its 404 into the "not found or no access" state.
 */
export async function ChannelPage({ params, searchParams }: ChannelPageProps) {
  const { workspaceSlug, channelId } = await params;
  const { message, thread } = (await searchParams) ?? {};
  // A malformed id is ignored: the channel still opens, at its newest messages.
  const target = ChannelId.safeParse(thread === undefined ? message : undefined);

  const channel = ChannelId.safeParse(channelId);
  if (!channel.success) {
    notFound();
  }

  // `?aroundSeq=` opens the channel on one message (a search hit, UL-366). Anything but a seq that
  // fits a Postgres bigint (18 digits always do) is ignored: the channel then opens as usual.
  const aroundSeq = (await searchParams)?.aroundSeq;
  const jumpToSeq =
    typeof aroundSeq === 'string' &&
    aroundSeq.length <= 18 &&
    MessageSeq.safeParse(aroundSeq).success
      ? aroundSeq
      : null;

  return (
    <ChannelView
      workspaceSlug={workspaceSlug}
      // The api writes ids in lower case, and the cache is kept by them: one channel, one entry.
      channelId={channel.data.toLowerCase()}
      targetMessageId={target.success ? target.data.toLowerCase() : undefined}
      jumpToSeq={jumpToSeq}
      aiAssistant={isAiPanelEnabled(process.env.AI_PANEL_ENABLED)}
    />
  );
}
