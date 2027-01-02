import type { NotificationLevel } from '@app/contracts';
import { type DeliveryUser, nextAllowedAt } from '../notifications/quiet-time.js';

/**
 * What the decision is made on: plain facts about one person and one piece of news, with no message
 * row in them, so another kind of notification can ask the same question.
 */
export interface PushFacts extends DeliveryUser {
  /** The person caused it. */
  isAuthor: boolean;
  /** The channel is archived. */
  archived: boolean;
  /** Their effective level (docs/notifications.md A4). */
  level: NotificationLevel;
  /** It names them, or says `@here`. */
  mentioned: boolean;
  /** They have seen it already. */
  read: boolean;
}

/** Why somebody gets no push. Goes to logs and metrics, so it never says anything of the text. */
export type PushSkipReason = 'no_access' | 'author' | 'archived' | 'level' | 'quiet' | 'read';

export type PushDecision = { send: true } | { send: false; reason: PushSkipReason };

const no = (reason: PushSkipReason): PushDecision => ({ send: false, reason });

/**
 * Whether a phone may be told at `now` (UL-724): a pure function, asked again right before every
 * send. `null` stands for somebody who cannot read the channel (any more).
 *
 * Quiet time ("do not disturb", outside working hours) drops the push and does not delay it, unlike
 * rule A6: a "new message" hours later is noise, and the unread counter keeps the message.
 */
export function shouldPush(facts: PushFacts | null, now: Date): PushDecision {
  if (facts === null) return no('no_access');
  if (facts.isAuthor) return no('author');
  if (facts.archived) return no('archived');
  if (facts.level === 'NONE') return no('level');
  if (facts.level === 'MENTIONS' && !facts.mentioned) return no('level');
  if (nextAllowedAt(facts, now).getTime() > now.getTime()) return no('quiet');
  if (facts.read) return no('read');
  return { send: true };
}
