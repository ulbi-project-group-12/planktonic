/**
 * How a message body names people (UL-234, UL-235, UL-253): `<@userId>` for one user, `<!here>`
 * for everyone who reads the channel. The body keeps the id, never the name: the feed shows the
 * name the user has now.
 *
 * The same format lives in `@app/contracts` (`mention.ts`) once UL-234 and UL-235 land there;
 * this copy only keeps the composer and the feed independent of those open changes, and should
 * be replaced by the contracts exports when they are on `main`.
 */
const UUID = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}';

/** One user mention, `<@userId>`; the id is the first group. Global: use with `matchAll`/`split`. */
export const USER_MENTION_PATTERN = new RegExp(`<@(${UUID})>`, 'g');

/** The `@here` mention in a body. */
export const HERE_MENTION = '<!here>';

/** The token that mentions `userId`: `<@userId>`, lower-cased like the server stores ids. */
export function userMentionToken(userId: string): string {
  return `<@${userId.toLowerCase()}>`;
}
