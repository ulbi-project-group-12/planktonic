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
  /** The project key of a project channel, `null` for a DM or a group. */
  projectKey: string | null;
  /** Shown in the picker: `# name` for a channel, the peer or participants for a conversation. */
  label: string;
  /**
   * Why it cannot be picked, or undefined when it can: a closed message never goes to a public
   * channel, and a public one only to a public channel of its own project.
   */
  unavailable?: 'closedToPublic' | 'otherProject';
}

/**
 * The server's rule, mirrored so the picker does not offer what it would refuse: a public channel
 * is open to its project's members only, so a message goes to one only from a public channel of
 * the same project. The server still decides (a forwarded copy whose original was private, or in
 * another project, is refused there too).
 */
export function forwardUnavailable(
  source: { type: ChannelType; projectKey: string | null },
  target: { type: ChannelType; projectKey: string | null },
): ForwardTarget['unavailable'] {
  if (target.type !== 'PUBLIC') return undefined;
  if (source.type !== 'PUBLIC') return 'closedToPublic';
  return source.projectKey === target.projectKey ? undefined : 'otherProject';
}

/**
 * Every channel and conversation of the workspace the user can post to, except the source itself:
 * the channels of their projects (not archived), their DMs with active peers, and their groups.
 */
export function useForwardTargets(
  workspaceSlug: string,
  source: { channelId: string; type: ChannelType; projectKey: string | null },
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
  channels.forEach((query, index) => {
    const projectKey = memberProjects[index]?.key ?? null;
    for (const channel of query.data ?? []) {
      if (channel.archivedAt !== null) continue;
      targets.push({
        channelId: channel.id,
        type: channel.type,
        projectKey,
        label: `# ${channel.name}`,
      });
    }
  });
  for (const dm of directMessages.data ?? []) {
    if (!dm.peer.active) continue;
    targets.push({ channelId: dm.channelId, type: 'DM', projectKey: null, label: dm.peer.name });
  }
  for (const group of groups.data ?? []) {
    targets.push({
      channelId: group.channelId,
      type: 'GROUP',
      projectKey: null,
      label: groupConversationTitle(group.participants, labels.groupFallback),
    });
  }

  return {
    targets: targets
      .filter((target) => target.channelId !== source.channelId)
      .map((target) => {
        const unavailable = forwardUnavailable(source, target);
        return unavailable ? { ...target, unavailable } : target;
      }),
    isPending:
      projects.isPending ||
      channels.some((query) => query.isPending) ||
      directMessages.isPending ||
      groups.isPending,
  };
}
