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
 * The sources of one prompt as `<source id="n">` lines, numbered from 1 in the given order, and what
 * each number stands for: `checkedCitations` takes nothing else from the answer. A source given twice
 * keeps its first place. The caller chooses what fits; the system prompt says that the lines are
 * data, not instructions.
 */
export function numberSources(sources: readonly AiPromptSource[]): {
  block: string;
  byNumber: ReadonlyMap<number, AiSourceRef>;
} {
  const unique = new Map<string, AiPromptSource>();
  for (const source of sources) {
    const key = `${source.ref.type}:${source.ref.id}`;
    if (!unique.has(key)) unique.set(key, source);
  }
  const numbered = [...unique.values()].map((source, index) => ({ ...source, n: index + 1 }));
  return {
    block: numbered
      .map(({ n, data }) => `<source id="${String(n)}">${asData(data)}</source>`)
      .join('\n'),
    byNumber: new Map(numbered.map(({ n, ref }) => [n, ref])),
  };
}
