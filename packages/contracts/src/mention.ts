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
 * What a mention row says (`mentions.kind`). `USER`: the person was named with `<@userId>`.
 * `@here` and the like come with UL-235.
 */
export const MENTION_KINDS = ['USER'] as const;

export const MentionKind = z.enum(MENTION_KINDS);

export type MentionKind = z.infer<typeof MentionKind>;
