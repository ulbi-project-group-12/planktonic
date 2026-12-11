/**
 * Whether a recipient should not get a push for a message (UL-497): they already read it, or they
 * have the channel open right now. Read state (UL-229) and presence (UL-237) are separate tickets;
 * until they land, `NoPushSuppression` lets every push through, and their modules provide a real
 * implementation under this token.
 */
export const PUSH_SUPPRESSION = Symbol('PUSH_SUPPRESSION');

export interface PushSuppression {
  /** The recipients of `userIds` who should get no push for message `seq` of `channelId`. */
  suppressed(channelId: string, seq: bigint, userIds: string[]): Promise<Set<string>>;
}

export class NoPushSuppression implements PushSuppression {
  suppressed(): Promise<Set<string>> {
    return Promise.resolve(new Set());
  }
}
