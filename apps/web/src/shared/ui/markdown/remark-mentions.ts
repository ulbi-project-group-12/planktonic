import { HERE_MENTION, USER_MENTION_PATTERN } from '@/shared/lib';

interface MarkdownNode {
  type: string;
  value?: string;
  url?: string;
  title?: string | null;
  alt?: string | null;
  children?: MarkdownNode[];
  data?: Record<string, unknown>;
}

/**
 * `<!here>` reads as an HTML declaration to CommonMark: inline it becomes a raw `html` node, and
 * at the start of a line an HTML block that swallows the rest of the line, Markdown and all. So
 * the source is rewritten before parsing to this sentinel, which parses as plain text; the plugin
 * turns it back into `<!here>` everywhere but in text (code, link targets and titles, alt text).
 * It is built from a private-use character that a body cannot bring in: that character is
 * replaced in the body first, so no other text can turn into `@here`.
 */
const SENTINEL_CHAR = '\uE000';
const HERE_SOURCE_TOKEN = `${SENTINEL_CHAR}here${SENTINEL_CHAR}`;
// `<!here>` not escaped by the author: `\<!here>` is the text "<!here>", `\\<!here>` is not.
const UNESCAPED_HERE = /(?<=(?:^|[^\\])(?:\\\\)*)<!here>/g;

/** Prepares a message body for {@link remarkMentions}. */
function prepareMentionSource(content: string): string {
  return content.replaceAll(SENTINEL_CHAR, '\uFFFD').replace(UNESCAPED_HERE, HERE_SOURCE_TOKEN);
}

function restoreHere(value: string): string {
  return value.replaceAll(HERE_SOURCE_TOKEN, HERE_MENTION);
}

const MENTION_SPLIT = new RegExp(
  `(${USER_MENTION_PATTERN.source.replace('(', '(?:')}|${HERE_SOURCE_TOKEN})`,
  'g',
);

function mentionNode(token: string): MarkdownNode {
  const isHere = token === HERE_SOURCE_TOKEN;
  return {
    type: 'mention',
    data: {
      hName: 'span',
      hProperties: isHere
        ? { dataMention: 'here' }
        : { dataMention: 'user', dataUserId: token.slice(2, -1).toLowerCase() },
      // What the sanitizer sees; the `span` component renders the name in its place.
      hChildren: [{ type: 'text', value: isHere ? '@here' : '@' }],
    },
  };
}

function splitMentions(value: string): MarkdownNode[] | null {
  const parts = value.split(MENTION_SPLIT);
  if (parts.length === 1) return null;
  return parts.flatMap((part, index) => {
    if (index % 2 === 1) return [mentionNode(part)];
    return part === '' ? [] : [{ type: 'text', value: part }];
  });
}

/**
 * Remark plugin (UL-253): `<@userId>` and `<!here>` in text become mention nodes, rendered as a
 * `span[data-mention]` that the Markdown components show as `@Name`. Code (`inlineCode`, `code`)
 * keeps the token as written: a mention inside code is text, not a mention, so the composer never
 * writes one there either. Expects the source to have gone through {@link prepareMentionSource}.
 */
function remarkMentions() {
  return (tree: MarkdownNode): void => {
    const pending: MarkdownNode[] = [tree];

    for (let node = pending.pop(); node; node = pending.pop()) {
      const children = node.children;
      if (!children) continue;

      for (let index = children.length - 1; index >= 0; index -= 1) {
        const child = children[index];
        if (!child) continue;
        if (child.type === 'text') {
          const parts = child.value ? splitMentions(child.value) : null;
          if (parts) children.splice(index, 1, ...parts);
          continue;
        }
        if (child.value) child.value = restoreHere(child.value);
        if (child.url) child.url = restoreHere(child.url);
        if (child.title) child.title = restoreHere(child.title);
        if (child.alt) child.alt = restoreHere(child.alt);
        if (child.children) pending.push(child);
      }
    }
  };
}

export { prepareMentionSource, remarkMentions };
