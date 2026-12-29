interface MarkdownNode {
  type: string;
  value?: string;
  isSource?: boolean;
  data?: Record<string, unknown>;
  children?: MarkdownNode[];
}

/** The hast property the plugin sets on a mark; the sanitizer schema lets it through on a `span`. */
const CITATION_PROPERTY = 'dataCitation';
/** The same property as a DOM / React attribute. */
const CITATION_ATTRIBUTE = 'data-citation';

// The numbers count from 1: `[0]` and `[01]` are an index somebody wrote about.
const MARK = /\[([1-9]\d*)\]/g;

/** Inside these the text is already a link: a mark would nest one in another. */
const skippedParents = new Set(['link', 'linkReference']);

function splitMarks(value: string, numbers: ReadonlySet<number>): MarkdownNode[] {
  const parts: MarkdownNode[] = [];
  let last = 0;
  for (const match of value.matchAll(MARK)) {
    if (!numbers.has(Number(match[1]))) continue;
    if (match.index > last) parts.push({ type: 'text', value: value.slice(last, match.index) });
    parts.push({
      type: 'citation',
      data: {
        hName: 'span',
        hProperties: { [CITATION_PROPERTY]: match[1] },
        hChildren: [{ type: 'text', value: match[0] }],
      },
    });
    last = match.index + match[0].length;
  }
  if (last < value.length) parts.push({ type: 'text', value: value.slice(last) });
  return parts;
}

/**
 * Remark plugin (UL-403): `[2]` in text becomes a mark the caller draws, when 2 is one of `numbers`.
 * Any other number stays text, and so does everything in code: `items[1]` there is an index. So does
 * the source text the depth limit left, which may hold code.
 */
function remarkCitations(numbers: ReadonlySet<number>) {
  return (tree: MarkdownNode): void => {
    const pending: MarkdownNode[] = [tree];

    for (let node = pending.pop(); node; node = pending.pop()) {
      if (!node.children) continue;
      node.children = node.children.flatMap((child) => {
        if (child.isSource) return [child];
        if (child.type === 'text' && child.value) return splitMarks(child.value, numbers);
        if (!skippedParents.has(child.type)) pending.push(child);
        return [child];
      });
    }
  };
}

export { CITATION_ATTRIBUTE, CITATION_PROPERTY, remarkCitations };
