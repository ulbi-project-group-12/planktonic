import { formatUserMention, HERE_MENTION } from '@app/contracts';

/**
 * Mention input in the composer (UL-253). The textarea shows "@Name"; beside the draft the
 * composer keeps the mentions picked from the suggestions. Only those become `<@userId>` (or
 * `<!here>`) when the message is sent, so a name typed by hand never turns into a mention.
 */

/** A person (or `@here`) picked from the suggestions. `label` is what the textarea shows after `@`. */
export type PickedMention =
  { kind: 'user'; userId: string; label: string } | { kind: 'here'; label: 'here' };

export interface MentionCandidate {
  userId: string;
  name: string;
}

/** The longest query looked at: a name with a few words, not a whole sentence. */
const MAX_QUERY_LENGTH = 40;

/**
 * The `@` the caret is typing after, if any: an `@` at the start or after whitespace, followed by
 * at most {@link MAX_QUERY_LENGTH} characters on the same line. `start` is the index of the `@`.
 */
export function findMentionQuery(
  text: string,
  caret: number,
): { start: number; query: string } | null {
  const before = text.slice(0, caret);
  const at = before.lastIndexOf('@');
  if (at === -1) return null;
  if (at > 0 && !/\s/.test(before.charAt(at - 1))) return null;
  const query = before.slice(at + 1);
  if (query.length > MAX_QUERY_LENGTH || query.includes('\n')) return null;
  // A space right after `@` is not a mention ("email me @ 5").
  if (query.startsWith(' ')) return null;
  return { start: at, query };
}

/**
 * The suggestions for a query: people whose name has a word starting with it (case-insensitive),
 * then `@here` when it matches; the author is never offered.
 */
export function filterMentionCandidates(
  candidates: readonly MentionCandidate[],
  query: string,
  selfId: string | undefined,
  limit = 8,
): PickedMention[] {
  const needle = query.toLocaleLowerCase();
  const self = selfId?.toLowerCase();
  const people = candidates
    .filter(({ userId }) => userId.toLowerCase() !== self)
    .filter(({ name }) => {
      const lower = name.toLocaleLowerCase();
      return lower.startsWith(needle) || lower.split(/\s+/).some((word) => word.startsWith(needle));
    })
    .slice(0, limit)
    .map(({ userId, name }): PickedMention => ({ kind: 'user', userId, label: name }));
  const here: PickedMention[] = 'here'.startsWith(needle) ? [{ kind: 'here', label: 'here' }] : [];
  return [...people, ...here];
}

/** Replaces the typed `@query` (from `start` to `caret`) with `@Label `; returns the new caret. */
export function insertMention(
  text: string,
  start: number,
  caret: number,
  mention: PickedMention,
): { text: string; caret: number } {
  const inserted = `@${mention.label} `;
  const after = text.slice(caret).replace(/^ /, '');
  return { text: text.slice(0, start) + inserted + after, caret: start + inserted.length };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * The body to send: every `@Label` of a picked mention still in the text becomes `<@userId>` or
 * `<!here>`. Longer labels go first, so "@Ann Lee" is not taken as "@Ann" + " Lee". A label must
 * end at a word boundary: "@Annabel" is not a mention of a picked "Ann".
 */
export function encodeMentions(text: string, picked: readonly PickedMention[]): string {
  const unique = new Map<string, PickedMention>();
  for (const mention of picked) unique.set(mention.label, mention);
  const ordered = [...unique.values()].sort((a, b) => b.label.length - a.label.length);
  if (ordered.length === 0) return text;
  const pattern = new RegExp(
    `(^|[\\s(])@(${ordered.map((mention) => escapeRegExp(mention.label)).join('|')})(?![\\p{L}\\p{N}_])`,
    'gu',
  );
  return text.replace(pattern, (_match, lead: string, label: string) => {
    const mention = unique.get(label);
    if (!mention) return _match;
    return lead + (mention.kind === 'here' ? HERE_MENTION : formatUserMention(mention.userId));
  });
}

/** The picked mentions whose `@Label` is still in the text (the rest were deleted by hand). */
export function keepPresentMentions(
  text: string,
  picked: readonly PickedMention[],
): PickedMention[] {
  return picked.filter((mention) => text.includes(`@${mention.label}`));
}
