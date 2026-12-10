'use client';

import type { ComponentProps } from 'react';
import { useChannelMembers } from '@/entities/channel';
import { useAuthMe } from '@/shared/api';
import type { MentionCandidate } from '../model/mentions';
import { MessageComposer } from './message-composer';

interface ChannelComposerProps extends Omit<
  ComponentProps<typeof MessageComposer>,
  'mentionCandidates' | 'selfId'
> {
  workspaceSlug: string;
  type: 'PUBLIC' | 'PRIVATE' | 'DM' | 'GROUP';
  directMessagePeer?: { userId: string; name: string };
  groupParticipants?: readonly { userId: string; name: string }[];
}

/**
 * The composer with its `@` suggestions (UL-253): the people who read this channel. A project
 * channel asks its roster (for a public one: the project's members); a direct message offers its
 * peer, a group its participants, both already in the channel's own data.
 */
export function ChannelComposer({
  workspaceSlug,
  type,
  directMessagePeer,
  groupParticipants,
  ...composer
}: ChannelComposerProps) {
  const isProjectChannel = type === 'PUBLIC' || type === 'PRIVATE';
  const roster = useChannelMembers(workspaceSlug, composer.channelId, isProjectChannel);
  const me = useAuthMe();

  let candidates: readonly MentionCandidate[];
  if (isProjectChannel) candidates = roster.data?.members ?? [];
  else if (type === 'DM') candidates = directMessagePeer ? [directMessagePeer] : [];
  else candidates = groupParticipants ?? [];

  return <MessageComposer {...composer} mentionCandidates={candidates} selfId={me.data?.id} />;
}
