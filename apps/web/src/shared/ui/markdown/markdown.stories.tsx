import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { Markdown } from './markdown';

const basicSample = [
  'Hi! I prepared an update on the task: **bold text**, *italic* and inline code `pnpm test`.',
  '',
  '- First list item',
  '- Second item with an [external link](https://example.com)',
  '',
  '```ts',
  'function greet(name: string): string {',
  '  return `Hello, ${name}!`;',
  '}',
  '```',
].join('\n');

const longCodeSample = [
  'A 500-line code block (should scroll and not break the layout):',
  '',
  '```ts',
  ...Array.from({ length: 500 }, (_, i) => `const line${String(i + 1)} = "example payload value";`),
  '```',
].join('\n');

const longLinkSample = `A 300-character link: [follow the link](https://example.com/${'a'.repeat(300)})`;

const xssSample = [
  'XSS injection attempt:',
  '',
  'Script: <script>alert("xss")</script>',
  '',
  'Image with a handler: <img src="x" onerror="alert(1)" />',
  '',
  'Dangerous link: [click here](javascript:alert(1))',
  '',
  'Image from a foreign server (not loaded, stays a link): ![pixel](https://example.com/pixel.gif)',
  '',
  'Quote nested 500 deep (the first levels stay markup, the rest is text):',
  '',
  `${'>'.repeat(500)} text`,
].join('\n');

const gfmSample = [
  '# First-level heading',
  '## Second-level heading',
  '### Third-level heading',
  '',
  '> Quote: "tests for harmful input first, polish second".',
  '> > Nested quote.',
  '',
  '3. The list continues from three',
  '4. Fourth item',
  '   - nested item',
  '',
  '- [x] tests written',
  '- [ ] review passed',
  '',
  '| Column | Value | A very long column that does not fit into a narrow message |',
  '| :-- | --: | :-- |',
  '| `rehype-sanitize` | 6.0.0 | ~~strikethrough~~ text and a link https://example.com |',
  '',
  '---',
  '',
  'Text with a footnote[^1].',
  '',
  '[^1]: Footnote text with a back link.',
].join('\n');

const meta = {
  title: 'shared/Atoms/Markdown',
  component: Markdown,
  parameters: {
    layout: 'padded',
  },
} satisfies Meta<typeof Markdown>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Playground: Story = {
  args: {
    content: basicSample,
  },
};

export const ThemesAndEdgeCases: Story = {
  args: { content: basicSample },
  globals: { theme: 'light' },
  render: () => (
    <div className="flex flex-col gap-8 bg-app p-6 font-sans">
      {(['light', 'dark'] as const).map((theme) => (
        <div key={theme} className={theme === 'dark' ? 'dark' : undefined}>
          <div className="flex max-w-2xl flex-col gap-4 rounded-2xl border border-line bg-surface p-6 text-fg-primary">
            <h3 className="text-base font-bold">
              {theme === 'light' ? 'Light theme' : 'Dark theme'}
            </h3>
            <div className="rounded-xl border border-line bg-app p-4">
              <Markdown content={basicSample} />
            </div>
            <div className="rounded-xl border border-line bg-app p-4">
              <Markdown content={gfmSample} />
            </div>
            <div className="rounded-xl border border-line bg-app p-4">
              <Markdown content={longLinkSample} />
            </div>
            <div className="rounded-xl border border-line bg-app p-4">
              <Markdown content={xssSample} />
            </div>
          </div>
        </div>
      ))}
    </div>
  ),
};

export const LongCodeBlock: Story = {
  args: {
    content: longCodeSample,
  },
};

const taskMentionSample = [
  'Took WEB-123, the fix for WEB-7 goes after it.',
  '',
  '- Stays text: API-12 (another project), XWEB-1, web-1, WEB-012',
  '- Stays code: `WEB-123` and a [link labelled WEB-5](https://example.com)',
  '',
  '```',
  'git checkout -b feat/WEB-123',
  '```',
].join('\n');

/** Keys of the channel project become links to the task card (UL-290); the rest stays as is. */
export const TaskMentions: Story = {
  args: {
    content: taskMentionSample,
    softBreaks: true,
    taskMentions: {
      projectKey: 'WEB',
      taskHref: (taskKey) => `/workspaces/acme/projects/WEB/tasks/${taskKey}`,
    },
  },
};

/** A text nobody vouches for, such as an AI answer: the same attacks, and nothing is a link. */
export const Untrusted: Story = {
  args: {
    content: [
      xssSample,
      '',
      'Inline [label](https://evil.example/?q=secret), bare https://evil.example, <a@evil.example>,',
      '[reference][evil], and a footnote that still jumps[^1].',
      '',
      '[evil]: https://evil.example',
      '[^1]: Footnote with a [link](https://evil.example).',
    ].join('\n'),
    links: 'none',
  },
};

/** Only the numbers the caller listed become marks. */
export const WithCitations: Story = {
  args: {
    content: 'The launch moved to Friday [1][2]. No source has the number [7]; nor `items[1]`.',
    links: 'none',
    citations: {
      numbers: new Set([1, 2]),
      render: (n) => <sup className="px-0.5 font-bold text-brand-text">{n}</sup>,
    },
  },
};
