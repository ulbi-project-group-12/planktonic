import type { Root } from 'mdast';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { cutText } from '../cut-text.js';
import {
  CODE_PLACES,
  type CodeRange,
  fencedBlocks,
  maskCode,
  mayCutCode,
  nestedFences,
  nodesOf,
  parseMarkdown,
  unmaskCode,
} from './ai-answer-code.js';
import type { AiPromptSource, AiSourceRef } from './ai-source-prompt.js';

/** The longest answer that is stored. */
export const AI_ANSWER_MAX_CHARS = 4_000;

/** Read of a model's text at most: what follows would be cut anyway. */
const MAX_INPUT_CHARS = 20_000;

/** One construct can hide another: the steps are repeated until the text stays as it is. */
const MAX_ROUNDS = 8;

/** The prompt an answer belongs to, as `numberSources` returned it. */
interface AnsweredPrompt {
  byNumber: ReadonlyMap<number, AiSourceRef>;
  used: readonly AiPromptSource[];
}

/** What may stay in one text. */
interface CleaningRules {
  byNumber: AnsweredPrompt['byNumber'];
  known: ReadonlySet<string>;
  inAppLinks: boolean;
}

/**
 * The text of an answer as Markdown that leads nowhere the server does not know (UL-397). A source
 * can talk a model into writing a link whose address carries what other sources say, so:
 *
 * - A link becomes its label, in every form Markdown and GFM have; only a plain path inside the app
 *   stays a link. An image becomes its alternative text.
 * - An address (`https://…`, `www.…`, an email) goes, unless one of the sources holds that very one.
 * - `[1, 2]` becomes `[1][2]`, and the marker of a number that is no source goes. `cited` are the
 *   numbers of the markers left. Sources count from 1, so `[0]` is no marker and stays: it is an
 *   index. `items[1]` outside code cannot be told from a word with its citation and is one.
 * - Code spans and fenced blocks stay as they are, their brackets are no markers (`maskCode`). A
 *   block inside a list or a quote is kept only if the result, parsed as the renderer parses it, still
 *   has it as a block and leads nowhere else; if not, such blocks are cleaned as text (UL-398).
 *
 * With `inAppLinks: false` a path inside the app is no link either, and a block inside a list or a quote
 * is cleaned as text.
 *
 * The cleaning does not use the renderer's parser, for the reason in `message-plain-text.ts`: it is superlinear on crafted
 * input. Every pattern here is bounded, and what a pattern does not understand loses the characters
 * that would make it a link.
 */
export function cleanAnswerText(
  answer: string,
  prompt: AnsweredPrompt,
  { inAppLinks = true }: { inAppLinks?: boolean } = {},
): { text: string; cited: number[] } {
  const rules = { byNumber: prompt.byNumber, known: knownAddresses(prompt.used), inAppLinks };
  // Twice: the cut may leave the start of an address, which is another address, or half a block.
  const long = answer.slice(0, MAX_INPUT_CHARS);
  const whole = cleanAroundCode(long, rules, 'unchecked');
  // Half a block is cleaned as text and may grow by that: then less is taken, in growing steps.
  let limit = AI_ANSWER_MAX_CHARS;
  for (let step = 0; ;) {
    // The parser is used a fixed number of times: a text that has to shrink again goes without it.
    const blocks = step === 0 ? 'checked' : 'as text';
    const cut = cleanAroundCode(cutText(whole.text, limit), rules, blocks);
    const over = cut.text.length - AI_ANSWER_MAX_CHARS;
    if (over <= 0) return { text: cut.text, cited: cut.cited };
    step = Math.max(over, step * 2);
    limit = Math.max(0, limit - step);
  }
}

function cleanAroundCode(
  answer: string,
  rules: CleaningRules,
  // What to do with the blocks of lists and quotes. `unchecked` is for a text that is cleaned again.
  blocks: 'checked' | 'unchecked' | 'as text',
): { text: string; cited: number[] } {
  const visible = answer
    .toWellFormed()
    .replace(/\r\n?/g, '\n')
    .replace(INVISIBLE, '')
    .replace(CODE_PLACES, '');
  const nested = blocks === 'as text' || !rules.inAppLinks ? [] : nestedFences(visible);
  if (nested.length > 0) {
    const kept = cleanWith(visible, nested, rules);
    if (blocks === 'unchecked' || isAsMasked(kept, rules.known)) return kept;
  }
  return cleanWith(visible, [], rules);
}

function cleanWith(
  visible: string,
  nested: readonly CodeRange[],
  rules: CleaningRules,
): { text: string; cited: number[]; blocks: string[] } {
  const clean = (strict: boolean) => {
    const { text, pieces, blocks } = maskCode(visible, { strict, blocks: nested });
    return { text: settled(text, rules), pieces, blocks };
  };
  let cleaned = clean(false);
  if (mayCutCode(cleaned)) cleaned = clean(true);
  return {
    text: unmaskCode(cleaned),
    cited: Array.from(cleaned.text.matchAll(MARKER), ([, n]) => Number(n)),
    blocks: cleaned.blocks,
  };
}

/**
 * Whether the renderer reads every block taken out as a block of its own, and finds nothing that
 * leads elsewhere. No, too, for a text that cannot be parsed in good time.
 */
export function isAsMasked(
  { text, blocks }: { text: string; blocks: readonly string[] },
  known: ReadonlySet<string>,
): boolean {
  const tree = parseMarkdown(text);
  if (tree === null) return false;
  const read = fencedBlocks(text, tree).map(({ start, end }) => text.slice(start, end));
  const allRead = blocks.every((block) => {
    const at = read.indexOf(block);
    if (at !== -1) read.splice(at, 1);
    return at !== -1;
  });
  return allRead && !leadsElsewhere(tree, known);
}

function leadsElsewhere(tree: Root, known: ReadonlySet<string>): boolean {
  for (const { node } of nodesOf(tree)) {
    if (!('url' in node) || isInAppPath(node.url)) continue;
    const bare = node.url.replace(/^(?:mailto:|http:\/\/)/, '');
    if (![node.url, bare].some((url) => known.has(addressKey(url)))) return true;
  }
  return false;
}

function settled(text: string, { byNumber, known, inAppLinks }: CleaningRules): string {
  const references = new Set<string>();
  let current = text;
  for (let round = 0; round < MAX_ROUNDS; round += 1) {
    const next = withoutAddresses(
      withoutLinks(withCheckedMarkers(asRead(current), byNumber), references, inAppLinks),
      known,
    );
    if (next === current) return current.trim();
    current = next;
  }
  // Nested deeper than any honest answer: nothing in it stays markup.
  return current.replace(/[[\]<>():@\\&]|www\./gi, ' ').trim();
}

/** Characters nobody sees; the two joiners stay, emoji and some scripts need them. */
const INVISIBLE = /(?![\t\n\u200C\u200D])[\p{Cc}\p{Cf}]/gu;

/** What an address may consist of up to the end of its domain. An escape elsewhere hides nothing. */
const ADDRESS_CHARACTERS = /^[\w.:/@+-]+$/;

/** The characters a reader of the rendered text gets, where an address could hide behind them. */
function asRead(text: string): string {
  return (
    text
      .replace(/\\([:/.@_+-])/g, '$1')
      .replace(/&#(?:x([\da-f]{1,6})|(\d{1,7}));/gi, (_all, hex?: string, decimal?: string) => {
        const code = hex === undefined ? Number(decimal) : Number.parseInt(hex, 16);
        return code <= 0x10ffff ? String.fromCodePoint(code).replace(CODE_PLACES, '') : '';
      })
      .toWellFormed()
      .replace(INVISIBLE, '')
      .replace(/&[a-z][a-z\d]{1,31};/gi, (entity) => {
        const read = readEntity(entity);
        return ADDRESS_CHARACTERS.test(read) ? read : entity;
      })
      // Left over by `maskCode`; and a backslash there would keep a span from opening.
      .replace(/`+|~{3,}|\\+(?=[\uE000-\uF8FF])/g, '')
  );
}

/** By the renderer's own parser, which knows all the names; a single entity is no work for it. */
function readEntity(entity: string): string {
  const [paragraph] = fromMarkdown(entity).children;
  const [text] = paragraph?.type === 'paragraph' ? paragraph.children : [];
  return text?.type === 'text' ? text.value : entity;
}

const MARKER = /\[([1-9]\d*)\]/g;
const MARKER_LIST = /\[ {0,3}\d+(?: {0,3}[,;] {0,3}\d+){1,50} {0,3}\]/g;

function withCheckedMarkers(text: string, byNumber: AnsweredPrompt['byNumber']): string {
  return text
    .replace(MARKER_LIST, (list) => {
      const numbers = Array.from(list.matchAll(/\d+/g), ([n]) => n);
      return numbers.some((n) => n.startsWith('0')) ? list : numbers.map((n) => `[${n}]`).join('');
    })
    .replace(/ ?\[([1-9]\d*)\]/g, (marker, n: string) => (byNumber.has(Number(n)) ? marker : ''));
}

/** `[label](address "title")`, the label with at most one level of brackets inside. */
const INLINE_LINK = /(!?)\[((?:[^[\]\n]|\[[^[\]\n]{0,100}\]){0,500})\]\(([^()\n]{0,2000})\)|\]\(/g;
/** `[ref]: address "title"` on a line of its own, in a quote too. */
const DEFINITION =
  /^[ \t]{0,3}(?:>[ \t]?){0,10}\[([^[\]\n]{1,500})\]:[ \t]*(?=[</#]|www\.|[a-z][a-z\d+.-]{1,30}:)\S{1,2000}(?:[ \t]+["'(][^\n]{0,500})?[ \t]*$/gim;
const REFERENCE = /!?\[([^[\]\n]{1,500})\](?:\[([^[\]\n]{0,500})\])?/g;
/** Tags that lead somewhere or load something. */
const HTML_TAG =
  /<\/?(?:a|area|audio|base|button|embed|form|iframe|image|img|input|link|meta|object|script|source|style|svg|track|video)(?=[\s/>])[^<>]{0,2000}>/gi;
/** `<scheme:…>`, of any scheme, and `<name@host>`. */
const AUTOLINK =
  /<([a-z][a-z\d+.-]{1,31}:[^<>\s]{0,2000})>|<(?=[a-z][a-z\d+.-]{1,31}:|[^<>\s@]+@)/gi;

function withoutLinks(text: string, references: Set<string>, inAppLinks: boolean): string {
  // A label that is a number is a citation the model wrote as a link.
  const plain = (label: string) => (/^\d+$/.test(label) ? `[${label}]` : label);
  return (
    text
      .replace(INLINE_LINK, (link, image?: string, label?: string, target?: string): string => {
        if (label === undefined || target === undefined) return '] (';
        const path = /^\s*(\S+)/.exec(target)?.[1] ?? '';
        const stays =
          inAppLinks && !image && !/^\d*$/.test(label) && !/[[\]]/.test(label) && isInAppPath(path);
        return stays ? `[${label}](${path})` : plain(label);
      })
      .replace(DEFINITION, (_line, reference: string) => {
        references.add(referenceKey(reference));
        return '';
      })
      // Any other definition: a space makes it a text.
      .replaceAll(']:', '] :')
      .replace(REFERENCE, (link, label: string, reference?: string) => {
        if (!references.has(referenceKey(reference === '' ? label : (reference ?? label))))
          return link;
        return plain(label) + (reference && /^\d+$/.test(reference) ? `[${reference}]` : '');
      })
      .replace(HTML_TAG, '')
      .replace(AUTOLINK, (_all, address?: string) => address ?? '')
      // `<name@host>` wins over a code span that starts inside it, and a name may hold backticks.
      .replace(/<(?=[\w.!#$%&'*+/=?^{|}~-]*[\uE000-\uF8FF])/g, '< ')
      // Any other HTML, which could take the code after it along: a space makes it a text.
      .replace(/<(?=[a-z/!?])/gi, '< ')
  );
}

const referenceKey = (reference: string) => reference.trim().replace(/\s+/g, ' ').toLowerCase();

/** `/a/b?c=d#e`, written plainly: no other host, no escape, no entity. */
function isInAppPath(path: string): boolean {
  return /^\/[\w.~%/?=&#-]*$/.test(path) && !path.includes('//');
}

/** To the next blank, as the longest of the renderer's own rules. */
const ADDRESS = /(?:[a-z][a-z\d+.-]{1,30}:\/\/|www\.)[^ \t\n]*/gi;
/** `zod@4.1.2` is no email: no renderer links a domain without a letter after a dot. */
const EMAIL = /<?(?:mailto:|xmpp:)?([\w.+-]{1,64}@[\w.-]*\.[\w-]*[a-z][\w.-]*)>?/gi;

function withoutAddresses(text: string, known: ReadonlySet<string>): string {
  return text
    .replace(ADDRESS, (match) => {
      const address = withoutEnding(match);
      const ending = match.slice(address.length);
      // The renderer may count the ending as a part of the address: a long one could say something.
      return known.has(addressKey(match)) ? address + ending.slice(0, 4) : ending;
    })
    .replace(EMAIL, (_all, address: string) => (known.has(addressKey(address)) ? address : ''));
}

/** The addresses in the texts the model was shown. */
function knownAddresses(sources: readonly AiPromptSource[]): ReadonlySet<string> {
  const known = new Set<string>();
  for (const { data } of sources) {
    for (const value of Object.values(data)) {
      if (typeof value !== 'string') continue;
      for (const [address] of value.matchAll(ADDRESS)) known.add(addressKey(address));
      for (const [, address = ''] of value.matchAll(EMAIL)) known.add(addressKey(address));
    }
  }
  return known;
}

const addressKey = (address: string) => withoutEnding(address).replace(/\/$/, '');

/** Without the punctuation that follows an address in a sentence. */
function withoutEnding(address: string): string {
  let end = address.length;
  while (ENDING.includes(address.charAt(end - 1)) && end > 0) end -= 1;
  return address.slice(0, end);
}

const ENDING = '.,;:!?()[]{}\'"*_~`|<>\u00BB\u201D\u2019\u2026';
