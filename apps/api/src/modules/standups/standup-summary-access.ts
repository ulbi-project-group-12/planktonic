import type { AccessService } from '../../core/access/access.service.js';

/** Where a day's answers are: its project and the channel of its thread as it is now. */
export interface SummaryPlace {
  workspaceId: string;
  projectId: string;
  channelId: string;
}

/**
 * Who may have a day summarized: a project member who may write in the channel of its thread, which
 * includes reading it. Asked at `POST`, and again right before the answers go to a model.
 */
export async function maySummarize(
  access: Pick<AccessService, 'can'>,
  userId: string,
  { workspaceId, projectId, channelId }: SummaryPlace,
): Promise<boolean> {
  const user = { id: userId };
  return (
    (await access.can(user, 'project.standup.answer', { workspaceId, projectId })) &&
    (await access.can(user, 'channel.message.send', { channelId }))
  );
}
