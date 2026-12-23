import { fromMarkdown } from 'mdast-util-from-markdown';
import { HERE_MENTION, USER_MENTION_PATTERN, userMentionToken } from '@/shared/lib';

/**
 * The composer side of mentions (UL-253). The textarea shows `@Name`; next to the draft the
 * composer keeps the mentions picked from the suggestion list. On send, only those `@Name` turn
 * into `<@userId>` (`@here` into `<!here>`), so a name typed by hand never becomes a mention.
 */

/** `userId` of the `@here` entry in the suggestions and in the picks. */
export const HERE_PICK_ID = 'here';

/** A mention picked from the suggestion list: what the textarea shows after `@`, and whom. */
export interface MentionPick {
  label: string;
  userId: string;
}

export interface MentionCandidate {
  userId: string;
  name: string;
  /** What `@` inserts, unique among the candidates; the name unless two people share it. */
  label?: string;
}

/**
 * Gives every candidate a label no one else has, so a pick always points at one person: two
 * people named `Ann` become `Ann (1)` and `Ann (2)`, in the order the list shows them.
 */
export function withMentionLabels(candidates: readonly MentionCandidate[]): MentionCandidate[] {
  const counts = new Map<string, number>();
  for (const { name } of candidates) counts.set(name, (counts.get(name) ?? 0) + 1);
  const seen = new Map<string, number>();
  return candidates.map((candidate) => {
    if ((counts.get(candidate.name) ?? 0) < 2) return { ...candidate, label: candidate.name };
    const index = (seen.get(candidate.name) ?? 0) + 1;
    seen.set(candidate.name, index);
    return { ...candidate, label: `${candidate.name} (${String(index)})` };
  });
}

/** The `@…` being typed: where its `@` is and the text after it up to the caret. */
export interface MentionTrigger {
  start: number;
  query: string;
}

const MAX_QUERY_LENGTH = 40;
const MAX_SUGGESTIONS = 8;
// What may come right before `@`: the start, whitespace or an opening bracket/quote. Not a letter:
// `ann@example.com` is an address, not a mention.
const TRIGGER_PATTERN = new RegExp(
  `(?:^|[\\s([{"'«])@([^\\s@]{0,${String(MAX_QUERY_LENGTH)}})$`,
  'u',
);

/**
 * Where Markdown sees code: code blocks (fenced or indented, in lists too) and inline code spans,
 * as `[start, end)` ranges. A mention in code is text, not a mention (the feed shows code as
 * written), so the composer neither suggests nor encodes one there. Parsed with the same CommonMark
 * parser the feed renders with, so the two agree on escaped backticks, list nesting and the like.
 */
interface ParsedNode {
  type: string;
  position?: { start: { offset?: number }; end: { offset?: number } };
  children?: ParsedNode[];
}

export function codeRanges(text: string): [number, number][] {
  const ranges: [number, number][] = [];
  const pending: ParsedNode[] = [fromMarkdown(text)];
  for (let node = pending.pop(); node; node = pending.pop()) {
    if (node.type === 'code' || node.type === 'inlineCode') {
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      if (start !== undefined && end !== undefined) ranges.push([start, end]);
    } else if (node.children) {
      pending.push(...node.children);
    }
  }
  return ranges.sort((left, right) => left[0] - right[0]);
}

function inRanges(position: number, ranges: readonly [number, number][]): boolean {
  return ranges.some(([start, end]) => position >= start && position < end);
}

/** The mention being typed at `caret`, if any; `null` in code or when the caret is elsewhere. */
export function findMentionTrigger(text: string, caret: number): MentionTrigger | null {
  const match = TRIGGER_PATTERN.exec(text.slice(0, caret));
  if (!match) return null;
  const query = match[1] ?? '';
  const start = caret - query.length - 1;
  if (inRanges(start, codeRanges(text))) return null;
  return { start, query };
}

/**
 * The suggestions for `query`: people whose name, or a word of it, starts with the query, case
 * ignored, then `@here`.
 */
export function filterMentionCandidates(
  candidates: readonly MentionCandidate[],
  query: string,
  offerHere: boolean,
): MentionCandidate[] {
  const needle = query.toLocaleLowerCase();
  const startsWith = (value: string) =>
    value.toLocaleLowerCase().startsWith(needle) ||
    value.split(/\s+/).some((word) => word.toLocaleLowerCase().startsWith(needle));
  const people = candidates.filter((candidate) => startsWith(candidate.name));
  const here = offerHere && HERE_PICK_ID.startsWith(needle);
  return [
    ...people.slice(0, here ? MAX_SUGGESTIONS - 1 : MAX_SUGGESTIONS),
    ...(here ? [{ userId: HERE_PICK_ID, name: HERE_PICK_ID }] : []),
  ];
}

/**
 * Replaces the `@query` before `caret` with `@label` and a space; returns the new text and the
 * caret after the inserted mention.
 */
export function insertMention(
  text: string,
  trigger: MentionTrigger,
  caret: number,
  label: string,
): { value: string; caret: number } {
  const after = text.slice(caret);
  const spacer = /^\s/.test(after) ? '' : ' ';
  const inserted = `@${label}${spacer}`;
  const value = text.slice(0, trigger.start) + inserted + after;
  return { value, caret: trigger.start + inserted.length + (spacer === '' ? 1 : 0) };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function mentionPattern(labels: readonly string[]): RegExp {
  // Longest first, so `@Ann Lee` wins over `@Ann`; a letter right after the label means another
  // word (`@Annabel`), not this mention.
  const alternatives = [...labels]
    .sort((a, b) => b.length - a.length)
    .map((label) => escapeRegExp(label));
  return new RegExp(`(?<![\\p{L}\\p{N}_])@(${alternatives.join('|')})(?![\\p{L}\\p{N}_])`, 'gu');
}

/** The picks whose `@label` is still in the text: a deleted mention is forgotten. */
export function keepPresentPicks(text: string, picks: readonly MentionPick[]): MentionPick[] {
  if (picks.length === 0) return [];
  return picks.filter((pick) => text.match(mentionPattern([pick.label])) !== null);
}

/**
 * The body sent to the server: every picked `@label` outside code becomes `<@userId>`, a picked
 * `@here` becomes `<!here>`. Everything else, a hand-typed `@Name` included, stays as typed.
 */
export function encodeMentions(text: string, picks: readonly MentionPick[]): string {
  if (picks.length === 0) return text;
  const byLabel = new Map(picks.map((pick) => [pick.label, pick.userId]));
  const code = codeRanges(text);
  return text.replace(
    mentionPattern([...byLabel.keys()]),
    (match, label: string, offset: number) => {
      const userId = byLabel.get(label);
      if (userId === undefined || inRanges(offset, code)) return match;
      return userId === HERE_PICK_ID ? HERE_MENTION : userMentionToken(userId);
    },
  );
}

/** A character that makes `@Label` next to it part of a word (`mentionPattern`'s lookarounds). */
const WORD_CHAR = /^[\p{L}\p{N}_]$/u;

/**
 * The reverse of `encodeMentions`, for editing a stored body (UL-201): every `<@userId>` of a person
 * `nameOf` knows becomes `@Label` and `<!here>` becomes `@here`, with the picks that encode them
 * back on save. Labels are unique (`withMentionLabels`), so two people with one name stay apart.
 * Tokens in code stay as written, and so do a token glued to a letter or digit (`<@id>s`, `x<@id>`,
 * where `@Label` would not encode back), the token of someone `nameOf` does not know, and one whose
 * `@Label` is already in the body as plain text or is `@here`: decoding would lose the mention on
 * save, or make the plain text one.
 *
 * A body whose names would still not encode back exactly (two mentions with nothing between them,
 * `<@Ann> Lee` next to a mention of Ann Lee) comes back as written, with no picks: an edit must never
 * change a mention its author did not touch.
 */
export function decodeMentions(
  body: string,
  nameOf: (userId: string) => string | undefined,
): { text: string; picks: MentionPick[] } {
  const code = codeRanges(body);
  const pattern = new RegExp(`${USER_MENTION_PATTERN.source}|${escapeRegExp(HERE_MENTION)}`, 'g');
  const decodable = (token: string, offset: number) =>
    !inRanges(offset, code) &&
    !WORD_CHAR.test(body.slice(Math.max(0, offset - 1), offset)) &&
    !WORD_CHAR.test(body.slice(offset + token.length, offset + token.length + 1));

  const ids: string[] = [];
  for (const match of body.matchAll(pattern)) {
    const id = match[1]?.toLowerCase();
    if (id !== undefined && !ids.includes(id) && decodable(match[0], match.index)) ids.push(id);
  }
  const candidates = withMentionLabels(
    ids.flatMap((userId) => {
      const name = nameOf(userId);
      return name === undefined ? [] : [{ userId, name }];
    }),
  );
  // A label `encodeMentions` would also find in text that is not a mention would turn that text into
  // one on save: `@Ann` typed by hand next to a mention of Ann, or a person named `here` next to
  // `<!here>`. Such a label is not used; its tokens stay as written.
  const takenAsText = (label: string) =>
    [...body.matchAll(mentionPattern([label]))].some((match) => !inRanges(match.index, code));
  const hereFree = !takenAsText(HERE_PICK_ID);
  const labelOf = new Map(
    candidates.flatMap(({ userId, label = userId }) =>
      label === HERE_PICK_ID || takenAsText(label) ? [] : [[userId, label] as const],
    ),
  );
  const picks = new Map<string, MentionPick>();
  const text = body.replace(pattern, (token, id: string | undefined, offset: number) => {
    if (!decodable(token, offset)) return token;
    if (id === undefined) {
      if (!hereFree) return token;
      picks.set(HERE_PICK_ID, { label: HERE_PICK_ID, userId: HERE_PICK_ID });
      return '@here';
    }
    const label = labelOf.get(id.toLowerCase());
    if (label === undefined) return token;
    picks.set(id.toLowerCase(), { label, userId: id.toLowerCase() });
    return `@${label}`;
  });
  const used = [...picks.values()];
  // Ids compare in any letter case: `encodeMentions` writes them in lower case, a token left as it
  // was keeps its own.
  const lowerCaseIds = (value: string) =>
    value.replace(new RegExp(USER_MENTION_PATTERN.source, 'g'), (token) => token.toLowerCase());
  if (lowerCaseIds(encodeMentions(text, used)) !== lowerCaseIds(body))
    return { text: body, picks: [] };
  return { text, picks: used };
}
