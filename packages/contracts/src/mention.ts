import { z } from 'zod';

/**
 * How a message mentions a person (UL-234, UL-253): `<@userId>` in the message body, where
 * `userId` is the user's UUID. The composer inserts it when a person is picked from the `@`
 * suggestions, the feed renders it as the person's current name, and the server alone decides who
 * was mentioned when the message is sent.
 *
 * The body keeps the id, not the name: a name can change or repeat, an id cannot, so an old
 * message still points to the same person after they rename themselves.
 *
 * The id is matched in any letter case (a UUID is case-insensitive); {@link parseUserMentionIds}
 * returns it lowercased, the form Postgres prints.
 */
export const USER_MENTION_PATTERN =
  /<@([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})>/gi;

/** The text a composer inserts for a mention of `userId`. */
export function formatUserMention(userId: string): string {
  return `<@${userId.toLowerCase()}>`;
}

/**
 * The distinct ids of the people `body` mentions, lowercased, in order of first appearance.
 * Who of them may be notified (who can see the channel, who is not the author) is the server's
 * decision, not this function's.
 */
export function parseUserMentionIds(body: string): string[] {
  const ids = new Set<string>();
  for (const match of body.matchAll(USER_MENTION_PATTERN)) {
    const id = match[1];
    if (id !== undefined) ids.add(id.toLowerCase());
  }
  return [...ids];
}

/**
 * What a mention is of. `user` is a `<@userId>`; UL-235 adds `here` (everyone online in the
 * channel). Stored per mention row, so a mention counter can tell them apart.
 */
export const MENTION_KINDS = ['user'] as const;

export const MentionKind = z.enum(MENTION_KINDS);

export type MentionKind = z.infer<typeof MentionKind>;
