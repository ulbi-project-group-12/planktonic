interface MarkdownNode {
  type: string;
  value?: string;
  children?: MarkdownNode[];
}

/**
 * Remark plugin: a soft line break (a plain newline inside a paragraph, list item, quote or table
 * cell) becomes a hard `<br>`, the way chat messages expect Shift+Enter to show. Code and inline
 * code keep their own text nodes and are not touched. It works on the tree instead of CSS
 * `white-space: pre-wrap`, which misses list items without a `<p>` and turns the newlines between
 * blocks into blank lines.
 */
function remarkSoftBreaks() {
  return (tree: MarkdownNode): void => {
    const pending: MarkdownNode[] = [tree];

    for (let node = pending.pop(); node; node = pending.pop()) {
      const children = node.children;
      if (!children) continue;

      node.children = children.flatMap((child) => {
        if (child.type !== 'text' || !child.value?.includes('\n')) {
          if (child.children) pending.push(child);
          return [child];
        }
        return child.value
          .split('\n')
          .flatMap((part, index): MarkdownNode[] => [
            ...(index > 0 ? [{ type: 'break' }] : []),
            ...(part === '' ? [] : [{ type: 'text', value: part }]),
          ]);
      });
    }
  };
}

export { remarkSoftBreaks };
