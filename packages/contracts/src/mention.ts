import { z } from 'zod';

/**
 * How a message body names a person (UL-234, UL-253): the token `<@userId>`, with the user's id,
 * never their name. The composer (UL-253) writes it and the feed renders it as `@Name` with the
 * name the user has now, so renaming someone does not break old mentions, and two people with the
 * same name stay apart. The server alone decides who was mentioned: it reads these tokens from the
 * stored body when the message is sent (`mentionedUserIds`), whatever the client thinks.
 *
 * The id is a UUID in any letter case; the server lower-cases it, the form Postgres prints.
 * Anything else between `<@` and `>` is plain text, not a mention.
 */
export const MENTION_PATTERN =
  /<@([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})>/g;

/** The token that mentions `userId` in a message body: `<@userId>`. */
export function mentionToken(userId: string): `<@${string}>` {
  return `<@${userId.toLowerCase()}>`;
}

/**
 * The distinct ids mentioned in `body`, lower-cased, in order of first appearance. Whether each
 * one may be notified (reads the channel, is not the author) is the server's decision, not this
 * function's.
 */
export function mentionedUserIds(body: string): string[] {
  const ids = new Set<string>();
  for (const [, id = ''] of body.matchAll(MENTION_PATTERN)) {
    ids.add(id.toLowerCase());
  }
  return [...ids];
}

/**
 * `@here` in a message body (UL-235, UL-253): the token `<!here>`, exactly so. The composer writes
 * it when `@here` is picked and the feed renders it as `@here`; a hand-typed `@here` is plain text.
 *
 * The rule (UL-235): it mentions everyone who may read the channel when the message is sent or
 * edited, except the author, whether or not they are online. Presence (UL-237) is a hint that
 * changes every few seconds, while a mention row stays counted until it is read, so someone who was
 * away still finds it when they come back. A person also named with `<@userId>` in the same message
 * gets one mention, of kind `USER`.
 */
export const HERE_MENTION = '<!here>';

/** Whether `body` mentions `@here` (`<!here>`). */
export function mentionsHere(body: string): boolean {
  return body.includes(HERE_MENTION);
}

/**
 * What a mention row says (`mentions.kind`). `USER`: the person was named with `<@userId>`.
 * `HERE`: the message says `<!here>` and the person reads the channel (UL-235).
 */
export const MENTION_KINDS = ['USER', 'HERE'] as const;

export const MentionKind = z.enum(MENTION_KINDS);

export type MentionKind = z.infer<typeof MentionKind>;
