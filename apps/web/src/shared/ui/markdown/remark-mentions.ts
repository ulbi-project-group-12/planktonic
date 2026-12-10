import { HERE_MENTION, USER_MENTION_PATTERN } from '@app/contracts';

interface MarkdownNode {
  type: string;
  value?: string;
  data?: { hName?: string; hProperties?: Record<string, string> };
  children?: MarkdownNode[];
}

/** The HTML attribute names the renderer reads (`data-mention`, `data-user-id`). */
export const MENTION_KIND_ATTRIBUTE = 'data-mention';
export const MENTION_USER_ATTRIBUTE = 'data-user-id';

function mentionNode(properties: Record<string, string>, label: string): MarkdownNode {
  return {
    type: 'mention',
    data: { hName: 'span', hProperties: properties },
    children: [{ type: 'text', value: label }],
  };
}

const userMention = (userId: string) =>
  mentionNode({ dataMention: 'user', dataUserId: userId.toLowerCase() }, '@');
const hereMention = () => mentionNode({ dataMention: 'here' }, '@here');

/** Splits one text node at every `<@userId>` and `<!here>`; null when it holds none. */
function splitText(value: string): MarkdownNode[] | null {
  const pattern = new RegExp(
    `${USER_MENTION_PATTERN.source}|${HERE_MENTION.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`,
    'gi',
  );
  const parts: MarkdownNode[] = [];
  let last = 0;
  for (const match of value.matchAll(pattern)) {
    const start = match.index;
    if (start > last) parts.push({ type: 'text', value: value.slice(last, start) });
    const userId = match[1];
    parts.push(userId === undefined ? hereMention() : userMention(userId));
    last = start + match[0].length;
  }
  if (parts.length === 0) return null;
  if (last < value.length) parts.push({ type: 'text', value: value.slice(last) });
  return parts;
}

/**
 * Remark plugin (UL-253): `<@userId>` and `<!here>` in a message body (the format in
 * `@app/contracts`, mention.ts) become mention nodes, rendered as `<span data-mention>` that the
 * `Markdown` component turns into "@Name" / "@here". Raw HTML stays off: CommonMark reads
 * `<@uuid>` as plain text and `<!here>` as an `html` node (a declaration), and both are rebuilt
 * here as our own node, never passed through as HTML.
 *
 * Code (`inlineCode`, `code`) is not touched: there the body is shown as typed, `<@…>` included.
 * The server (UL-234) still counts such a mention for its notification; the composer never
 * inserts one inside code, so only a hand-typed id ends up there.
 */
function remarkMentions() {
  return (tree: MarkdownNode): void => {
    const pending: MarkdownNode[] = [tree];

    for (let node = pending.pop(); node; node = pending.pop()) {
      const children = node.children;
      if (!children) continue;

      node.children = children.flatMap((child) => {
        if (child.type === 'html' && child.value?.trim().toLowerCase() === HERE_MENTION) {
          return [hereMention()];
        }
        if (child.type === 'text' && child.value) {
          return splitText(child.value) ?? [child];
        }
        if (child.children && child.type !== 'mention') pending.push(child);
        return [child];
      });
    }
  };
}

export { remarkMentions };
