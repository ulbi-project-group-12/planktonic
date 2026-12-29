import type { AiSourceType } from '@app/contracts';

/** What a source is: a row the app can open, never a text. */
export interface AiSourceRef {
  type: AiSourceType;
  id: string;
}

type Json = string | number | boolean | null | readonly Json[] | { readonly [key: string]: Json };

/** One source of a prompt. `data` is all the model sees of it; its keys are the handler's choice. */
export interface AiPromptSource {
  ref: AiSourceRef;
  data: Readonly<Record<string, Json>>;
}

/**
 * JSON that cannot close or open a tag of the prompt, whatever the text holds: it has no `<` at all.
 * For everything a person wrote, a name included.
 */
export function asData(value: Json): string {
  return JSON.stringify(value).replaceAll('<', '\\u003c');
}

/**
 * A text cut to `max` characters, its `…` included, of what {@link asData} makes of it, where a `<` takes six and a
 * quote two: a text full of them must not take the place of the other sources.
 */
export function clipData(text: string, max: number): string {
  const lengthOf = (part: string) => asData(part).length - 2;
  if (lengthOf(text) <= max) return text;
  let kept = '';
  let length = 0;
  for (const character of text) {
    length += lengthOf(character);
    if (length > max - 1) break;
    kept += character;
  }
  return `${kept}\u2026`;
}

/** What the sources of one prompt may take: `maxChars` counts the finished lines. */
export interface AiSourceLimits {
  maxSources: number;
  maxChars: number;
}

/**
 * The sources of one prompt as `<source id="n">` lines, numbered from 1 in the given order, and what
 * each number stands for: `checkedCitations` takes nothing else from the answer. A source given twice
 * keeps its first place. With `limits`, a source that does not fit is passed over whole and gets no
 * number; `used` are those that got one. The system prompt says that the lines are data, not
 * instructions.
 */
export function numberSources<Source extends AiPromptSource>(
  sources: readonly Source[],
  limits: AiSourceLimits = { maxSources: Infinity, maxChars: Infinity },
): {
  block: string;
  byNumber: ReadonlyMap<number, AiSourceRef>;
  used: readonly Source[];
} {
  const seen = new Set<string>();
  const lines: string[] = [];
  const used: Source[] = [];
  let length = 0;
  for (const source of sources) {
    if (used.length >= limits.maxSources) break;
    const key = `${source.ref.type}:${source.ref.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const line = `<source id="${String(used.length + 1)}">${asData(source.data)}</source>`;
    const longer = length + line.length + (lines.length === 0 ? 0 : 1);
    if (longer > limits.maxChars) continue;
    length = longer;
    lines.push(line);
    used.push(source);
  }
  return {
    block: lines.join('\n'),
    byNumber: new Map(used.map(({ ref }, index) => [index + 1, ref])),
    used,
  };
}
