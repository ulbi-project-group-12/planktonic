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
 * `@here` in a message body (UL-235, UL-253): `<!here>`, a mention of everyone who may read the
 * channel when the message is sent (or edited), except the author. The composer inserts it when
 * `@here` is picked from the suggestions; the feed renders it as `@here`.
 *
 * Rule (UL-235): every current reader of the channel, not only those online. Presence (UL-237)
 * is a hint that changes every few seconds, while a mention row is counted as unread until it is
 * read: someone offline when it was sent still sees it when they come back, as with a personal
 * mention. Someone also mentioned by `<@userId>` in the same message gets one `user` mention.
 */
export const HERE_MENTION = '<!here>';

/** Whether `body` mentions `@here`. */
export function mentionsHere(body: string): boolean {
  return body.includes(HERE_MENTION);
}

/**
 * What a mention is of: `user` is a `<@userId>`, `here` is `<!here>`. Stored per mention row, so a
 * mention counter can tell them apart.
 */
export const MENTION_KINDS = ['user', 'here'] as const;

export const MentionKind = z.enum(MENTION_KINDS);

export type MentionKind = z.infer<typeof MentionKind>;
