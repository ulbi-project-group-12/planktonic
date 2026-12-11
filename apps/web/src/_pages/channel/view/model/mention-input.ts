import { HERE_MENTION, userMentionToken } from '@/shared/lib';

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
 * Where Markdown would see code: fenced blocks and inline code spans, as `[start, end)` ranges.
 * A mention in code is text, not a mention (the feed shows code as written), so the composer
 * neither suggests nor encodes one there. A close approximation of CommonMark, enough for this.
 */
export function codeRanges(text: string): [number, number][] {
  const ranges: [number, number][] = [];
  const fence = /^ {0,3}(`{3,}|~{3,})/;
  let offset = 0;
  let open: { marker: string; start: number } | null = null;
  const prose: [number, number][] = [];
  let proseStart = 0;

  for (const line of text.split('\n')) {
    const end = offset + line.length;
    const marker = fence.exec(line)?.[1];
    if (open) {
      if (
        marker?.startsWith(open.marker.charAt(0)) === true &&
        marker.length >= open.marker.length
      ) {
        ranges.push([open.start, end]);
        open = null;
        proseStart = end + 1;
      }
    } else if (marker) {
      prose.push([proseStart, offset]);
      open = { marker, start: offset };
    }
    offset = end + 1;
  }
  if (open) ranges.push([open.start, text.length]);
  else prose.push([proseStart, text.length]);

  for (const [from, to] of prose) {
    const segment = text.slice(from, to);
    const runs = [...segment.matchAll(/`+/g)];
    for (let index = 0; index < runs.length; index += 1) {
      const opening = runs[index];
      if (!opening) continue;
      const closing = runs.findIndex(
        (run, later) => later > index && run[0].length === opening[0].length,
      );
      const close = runs[closing];
      if (closing === -1 || !close) continue;
      ranges.push([from + opening.index, from + close.index + close[0].length]);
      index = closing;
    }
  }
  return ranges;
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
