interface MarkdownNode {
  type: string;
  value?: string;
  url?: string;
  data?: { hProperties?: Record<string, string> };
  children?: MarkdownNode[];
}

/**
 * Where task keys are recognized: the channel's own project and the address of a task card.
 * `shared` knows nothing about tasks or routes, so the page that knows the channel passes both in.
 */
interface TaskMentionOptions {
  /** The project key of the channel (`WEB`); a key with any other prefix stays text. */
  projectKey: string;
  /** The address of the task card for a key (`WEB-123`), a path on this site. */
  taskHref: (taskKey: string) => string;
}

/** The hast property the plugin sets on a mention link; the sanitizer schema allows only it. */
const TASK_KEY_PROPERTY = 'dataTaskKey';
/** The same property as a DOM / React attribute. */
const TASK_KEY_ATTRIBUTE = 'data-task-key';

// Same shapes as PROJECT_KEY_PATTERN and TASK_KEY_PATTERN in @app/contracts.
const PROJECT_KEY = /^[A-Z][A-Z0-9]{1,9}$/;
const TASK_KEY = /^[A-Z][A-Z0-9]{1,9}-[1-9]\d*$/;

/** Inside these the text is already a link (or a link label): a mention would nest `<a>`. */
const skippedParents = new Set(['link', 'linkReference']);

function isTaskKey(value: string): boolean {
  return TASK_KEY.test(value);
}

/**
 * `WEB-123` as a whole word: no letter, digit, `_` or `-` right before (so `XWEB-1` and
 * `A-WEB-1` stay text), no letter, digit, `_` or `-` right after (`WEB-12a`, `WEB-1-2`). A
 * number never starts with 0, like real task numbers.
 */
function mentionPattern(projectKey: string): RegExp {
  return new RegExp(`(?<![\\p{L}\\p{N}_-])${projectKey}-[1-9]\\d*(?![\\p{L}\\p{N}_-])`, 'gu');
}

function splitText(value: string, pattern: RegExp, options: TaskMentionOptions): MarkdownNode[] {
  const parts: MarkdownNode[] = [];
  let last = 0;
  for (const match of value.matchAll(pattern)) {
    const taskKey = match[0];
    if (match.index > last) parts.push({ type: 'text', value: value.slice(last, match.index) });
    parts.push({
      type: 'link',
      url: options.taskHref(taskKey),
      data: { hProperties: { [TASK_KEY_PROPERTY]: taskKey } },
      children: [{ type: 'text', value: taskKey }],
    });
    last = match.index + taskKey.length;
  }
  if (last === 0) return [{ type: 'text', value }];
  if (last < value.length) parts.push({ type: 'text', value: value.slice(last) });
  return parts;
}

/**
 * Remark plugin: a key of a task of the channel's project (`WEB-123`) in message text becomes
 * a link to the task card (UL-290). Only `text` nodes are read, so inline code, code blocks
 * and raw HTML (their own `inlineCode` / `code` / `html` nodes) are left alone, and the label
 * of a link or a reference link is skipped. Keys of other projects stay text, as in Linear or Jira.
 *
 * The link goes through `rehype-sanitize` like any other: its `href` must pass the protocol
 * allow-list, and the only extra the schema lets through is the `data-task-key` marker.
 */
function remarkTaskMentions(options?: TaskMentionOptions) {
  return (tree: MarkdownNode): void => {
    if (!options || !PROJECT_KEY.test(options.projectKey)) return;
    const pattern = mentionPattern(options.projectKey);
    const pending: MarkdownNode[] = [tree];

    for (let node = pending.pop(); node; node = pending.pop()) {
      const children = node.children;
      if (!children) continue;

      node.children = children.flatMap((child) => {
        if (child.type === 'text' && child.value) return splitText(child.value, pattern, options);
        if (child.children && !skippedParents.has(child.type)) pending.push(child);
        return [child];
      });
    }
  };
}

export {
  isTaskKey,
  remarkTaskMentions,
  TASK_KEY_ATTRIBUTE,
  TASK_KEY_PROPERTY,
  type TaskMentionOptions,
};
