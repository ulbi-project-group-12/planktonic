'use client';

import { useQueries } from '@tanstack/react-query';
import type { ChannelType } from '@app/contracts';
import {
  groupConversationTitle,
  useDirectMessages,
  useGroupConversations,
} from '@/entities/channel';
import { useProjects } from '@/entities/project';
import { channelList, getChannelListQueryKey } from '@/shared/api';

/** Where a message can be forwarded to (UL-200). */
export interface ForwardTarget {
  channelId: string;
  type: ChannelType;
  /** Shown in the picker: `# name` for a channel, the peer or participants for a conversation. */
  label: string;
  /** Why it cannot be picked, or undefined when it can. */
  unavailable?: 'closedToPublic';
}

/**
 * The server's rule, mirrored so the picker does not offer what it would refuse: a message from a
 * non-public channel never goes to a public one. The server still decides (a forwarded copy whose
 * original was private is refused there too).
 */
export function forwardUnavailable(
  sourceType: ChannelType,
  targetType: ChannelType,
): ForwardTarget['unavailable'] {
  return sourceType !== 'PUBLIC' && targetType === 'PUBLIC' ? 'closedToPublic' : undefined;
}

/**
 * Every channel and conversation of the workspace the user can post to, except the source itself:
 * the channels of their projects (not archived), their DMs with active peers, and their groups.
 */
export function useForwardTargets(
  workspaceSlug: string,
  source: { channelId: string; type: ChannelType },
  labels: { groupFallback: string },
): { targets: ForwardTarget[]; isPending: boolean } {
  const projects = useProjects(workspaceSlug);
  const memberProjects = (projects.data ?? []).filter((project) => project.canCreateChannel);
  const channels = useQueries({
    queries: memberProjects.map((project) => ({
      queryKey: getChannelListQueryKey(workspaceSlug, project.key),
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        channelList(workspaceSlug, project.key, { signal }),
    })),
  });
  const directMessages = useDirectMessages(workspaceSlug);
  const groups = useGroupConversations(workspaceSlug);

  const targets: ForwardTarget[] = [];
  for (const query of channels) {
    for (const channel of query.data ?? []) {
      if (channel.archivedAt !== null) continue;
      targets.push({
        channelId: channel.id,
        type: channel.type,
        label: `# ${channel.name}`,
      });
    }
  }
  for (const dm of directMessages.data ?? []) {
    if (!dm.peer.active) continue;
    targets.push({ channelId: dm.channelId, type: 'DM', label: dm.peer.name });
  }
  for (const group of groups.data ?? []) {
    targets.push({
      channelId: group.channelId,
      type: 'GROUP',
      label: groupConversationTitle(group.participants, labels.groupFallback),
    });
  }

  return {
    targets: targets
      .filter((target) => target.channelId !== source.channelId)
      .map((target) => {
        const unavailable = forwardUnavailable(source.type, target.type);
        return unavailable ? { ...target, unavailable } : target;
      }),
    isPending:
      projects.isPending ||
      channels.some((query) => query.isPending) ||
      directMessages.isPending ||
      groups.isPending,
  };
}
