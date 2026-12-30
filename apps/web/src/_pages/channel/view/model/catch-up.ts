import { askCatchUp } from '@/entities/ai-request';
import { frozenFirstUnread, useFrozenFirstUnread } from './new-divider';

/** Whether there is something to summarize; `unknown` until the unread state has loaded. */
export type CatchUpState = 'available' | 'nothing' | 'unknown';

export function useCatchUpState(channelId: string): CatchUpState {
  const firstUnreadSeq = useFrozenFirstUnread(channelId);
  if (firstUnreadSeq === undefined) return 'unknown';
  return firstUnreadSeq === null ? 'nothing' : 'available';
}

/**
 * Asks the AI panel to summarize what was unread when the channel was opened. From the frozen
 * position and not the read pointer, which moves on as soon as the messages are on screen.
 */
export function catchUp(
  workspaceSlug: string,
  channelId: string,
  openedFrom: HTMLElement | null,
): void {
  const firstUnreadSeq = frozenFirstUnread(channelId);
  if (firstUnreadSeq === undefined || firstUnreadSeq === null) return;
  const afterSeq = (BigInt(firstUnreadSeq) - 1n).toString();
  askCatchUp({ workspaceSlug, channelId, afterSeq, openedFrom });
}
