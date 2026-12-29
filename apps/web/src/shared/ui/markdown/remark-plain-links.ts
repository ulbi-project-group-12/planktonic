interface MarkdownNode {
  type: string;
  value?: string;
  isSource?: boolean;
  url?: string;
  alt?: string | null;
  label?: string | null;
  referenceType?: 'shortcut' | 'collapsed' | 'full';
  children?: MarkdownNode[];
}

const text = (value: string): MarkdownNode => ({ type: 'text', value });

/** The note where it was written, after its `[^label]:`. */
function plainNote({ label, children = [] }: MarkdownNode): MarkdownNode[] {
  const mark = `[^${label ?? ''}]: `;
  const [first, ...rest] = children;
  if (first?.type !== 'paragraph') {
    return [{ type: 'paragraph', children: [text(mark)] }, ...children.flatMap(plain)];
  }
  return [{ ...first, children: [text(mark), ...(first.children ?? [])] }, ...rest.flatMap(plain)];
}

function textOf(nodes: readonly MarkdownNode[]): string {
  return nodes.map((node) => node.value ?? textOf(node.children ?? [])).join('');
}

/** What stands in place of a node: itself, unless it leads somewhere. */
function plain(node: MarkdownNode): MarkdownNode[] {
  // `[label][ref]` reads as it is written. As its label alone it would lose a citation: the form of
  // two of them, `[1][2]`, is a link as well once the text defines `[2]`.
  const reference = node.referenceType === 'full' ? `[${node.label ?? ''}]` : '';
  switch (node.type) {
    case 'link': {
      const label = (node.children ?? []).flatMap(plain);
      return textOf(label).trim() === '' ? [text(node.url ?? '')] : label;
    }
    case 'image':
      return [text(node.alt?.trim() ? node.alt : (node.url ?? ''))];
    case 'linkReference':
      return [text('['), ...(node.children ?? []).flatMap(plain), text(`]${reference}`)];
    case 'imageReference':
      return [text(`![${node.alt ?? ''}]${reference}`)];
    case 'footnoteReference':
      return [text(`[^${node.label ?? ''}]`)];
    case 'footnoteDefinition':
      return plainNote(node);
    default:
      return [node];
  }
}

/**
 * Neighbouring texts as one, so that a `[2]` put together above is found by the next plugin. Source
 * text from the depth limit stays apart: that plugin leaves it alone.
 */
function joinTexts(nodes: MarkdownNode[]): MarkdownNode[] {
  const joined: MarkdownNode[] = [];
  for (const node of nodes) {
    const last = joined.at(-1);
    if (node.type === 'text' && last?.type === 'text' && !node.isSource && !last.isSource) {
      joined[joined.length - 1] = text(`${last.value ?? ''}${node.value ?? ''}`);
    } else joined.push(node);
  }
  return joined;
}

/**
 * Remark plugin for text nobody vouches for, such as an AI answer (UL-403): nothing in it leads
 * anywhere. A link becomes its label and an image its alternative text, or the address where there
 * is none; a reference stays as written. A prompt planted in a message can talk a model into a link
 * whose address carries what other messages say; one click, or an image that loads by itself, would
 * send it out. A footnote reads as written too: its number looks like the mark of a source, and its
 * note could say "Source 2: …".
 *
 * It works on the tree, after the parser has read every form a link can take.
 */
function remarkPlainLinks() {
  return (tree: MarkdownNode): void => {
    const pending: MarkdownNode[] = [tree];

    for (let node = pending.pop(); node; node = pending.pop()) {
      if (!node.children) continue;
      node.children = joinTexts(node.children.flatMap(plain));
      for (const child of node.children) pending.push(child);
    }
  };
}

export { remarkPlainLinks };
