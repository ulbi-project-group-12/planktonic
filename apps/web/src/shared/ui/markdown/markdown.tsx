import NextLink from 'next/link';
import { useId, useMemo } from 'react';
import type { ComponentProps, ReactNode } from 'react';
import type { Components } from 'react-markdown';
import ReactMarkdown, { defaultUrlTransform } from 'react-markdown';
import rehypeSanitize, { defaultSchema } from 'rehype-sanitize';
import remarkGfm from 'remark-gfm';
import { cn, inAppPath } from '@/shared/lib';
import { Citation, CitationsProvider, type RenderCitation } from './citation';
import { CITATION_ATTRIBUTE, CITATION_PROPERTY, remarkCitations } from './remark-citations';
import { remarkLimitDepth } from './remark-limit-depth';
import { remarkLinkedImages } from './remark-linked-images';
import { Mention } from './mention';
import { prepareMentionSource, remarkMentions } from './remark-mentions';
import { remarkPlainLinks } from './remark-plain-links';
import { remarkSoftBreaks } from './remark-soft-breaks';
import {
  isTaskKey,
  remarkTaskMentions,
  TASK_KEY_ATTRIBUTE,
  TASK_KEY_PROPERTY,
  type TaskMentionOptions,
} from './remark-task-mentions';

/** A task key found in the text, with the card address the caller gave for it. */
interface TaskMention {
  taskKey: string;
  href: string;
  children: ReactNode;
}

interface TaskMentions extends TaskMentionOptions {
  /**
   * Draws a mention instead of the plain link: the extension point for a mention that shows
   * the task status (UL-291). It must keep `href` as the link target.
   */
  render?: (mention: TaskMention) => ReactNode;
}

interface MarkdownCitations {
  /** The numbers that have a source: `[2]` becomes a mark only when 2 is one of them. */
  numbers: ReadonlySet<number>;
  /** Draws the mark in place of `[2]`. */
  render: RenderCitation;
}

interface MarkdownProps {
  content: string;
  className?: string;
  /**
   * `none` is for text nobody vouches for, such as an AI answer (UL-403): links and images of every
   * form are plain text, task mentions included; only footnotes still jump. Default: `all`.
   */
  links?: 'all' | 'none';
  /** Turns `[2]` in the text into the caller's mark of source 2 (UL-403). */
  citations?: MarkdownCitations;
  /** Plain newlines inside text render as line breaks (chat messages); off for documents. */
  softBreaks?: boolean;
  /** `<@userId>` and `<!here>` render as mentions (chat messages, UL-253); off for documents. */
  mentions?: boolean;
  /** Turns keys of the channel's project (`WEB-123`) into links to the task card (UL-290). */
  taskMentions?: TaskMentions;
}

// Same colors as the Link atom: the base brand color gives only 3.78:1 on the dark background.
const linkClassName =
  'text-brand-primary underline break-all hover:opacity-80 dark:text-brand-text';

const headingClassName = 'mt-3 mb-1 font-bold break-words first:mt-0 last:mb-0';

function DefaultTaskMention({ taskKey, href, children }: TaskMention) {
  return (
    <NextLink href={href} data-task-key={taskKey} className={linkClassName}>
      {children}
    </NextLink>
  );
}

type AnchorProps = ComponentProps<'a'> & { [TASK_KEY_ATTRIBUTE]?: unknown };

/**
 * Links. A task mention is told apart by the `data-task-key` marker that only the mention
 * plugin sets (Markdown has no syntax for attributes, and raw HTML is dropped); it opens in
 * the same tab, and only if the sanitizer left it a key-shaped marker and a path on this site.
 */
function linkComponent(renderTaskMention: (mention: TaskMention) => ReactNode) {
  return function MarkdownLink({
    href,
    id,
    'aria-label': ariaLabel,
    'aria-describedby': ariaDescribedBy,
    [TASK_KEY_ATTRIBUTE]: taskKey,
    children,
  }: AnchorProps) {
    // The sanitizer drops a URL with a scheme outside the allow-list; what is left is not a link.
    if (!href) return <span>{children}</span>;
    if (typeof taskKey === 'string' && isTaskKey(taskKey)) {
      const path = inAppPath(href);
      if (path !== undefined) return renderTaskMention({ taskKey, href: path, children });
    }
    if (!href.startsWith('#')) return <ExternalLink href={href}>{children}</ExternalLink>;
    return (
      // Footnote references and back-links: they find each other by `id`.
      <a
        id={id}
        href={href}
        aria-label={ariaLabel}
        aria-describedby={ariaDescribedBy}
        className={linkClassName}
      >
        {children}
      </a>
    );
  };
}

/** A link that leaves the page: always a new tab, never a handle on our window. */
function ExternalLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a href={href} target="_blank" rel="noopener noreferrer" className={linkClassName}>
      {children}
    </a>
  );
}

const MarkdownLink = linkComponent(DefaultTaskMention);

const markdownComponents: Components = {
  a: MarkdownLink,
  p: ({ children }) => <p className="mb-2 last:mb-0 break-words">{children}</p>,
  h1: ({ children }) => <h1 className={cn(headingClassName, 'text-body-l')}>{children}</h1>,
  h2: ({ id, className, children }) => (
    // `className` carries `sr-only` for the hidden "Footnotes" heading.
    <h2 id={id} className={cn(headingClassName, 'text-body', className)}>
      {children}
    </h2>
  ),
  h3: ({ children }) => <h3 className={headingClassName}>{children}</h3>,
  h4: ({ children }) => <h4 className={headingClassName}>{children}</h4>,
  h5: ({ children }) => <h5 className={headingClassName}>{children}</h5>,
  h6: ({ children }) => <h6 className={headingClassName}>{children}</h6>,
  ul: ({ className, children }) => (
    <ul
      className={cn(
        'mb-2 space-y-1 last:mb-0',
        // Task lists bring their own checkboxes instead of bullets.
        className?.includes('contains-task-list') ? 'list-none' : 'list-disc pl-5',
      )}
    >
      {children}
    </ul>
  ),
  ol: ({ start, children }) => (
    <ol start={start} className="mb-2 list-decimal pl-5 last:mb-0 space-y-1">
      {children}
    </ol>
  ),
  li: ({ id, children }) => (
    <li id={id} className="break-words">
      {children}
    </li>
  ),
  input: ({ type, checked, disabled }) => (
    <input
      type={type}
      checked={checked}
      disabled={disabled}
      readOnly
      className="mr-1.5 align-middle"
    />
  ),
  blockquote: ({ children }) => (
    <blockquote className="my-2 border-l-2 border-line-strong pl-3 text-fg-secondary last:mb-0">
      {children}
    </blockquote>
  ),
  hr: () => <hr className="my-3 border-line" />,
  table: ({ children }) => (
    <div className="my-2 overflow-x-auto last:mb-0">
      <table className="border-collapse text-left">{children}</table>
    </div>
  ),
  th: ({ style, children }) => (
    <th style={style} className="border border-line bg-sunken px-2 py-1 font-semibold">
      {children}
    </th>
  ),
  td: ({ style, children }) => (
    <td style={style} className="border border-line px-2 py-1">
      {children}
    </td>
  ),
  // Remote images are not loaded: the request would tell a third-party server who read the
  // message and when. The image stays reachable as an ordinary link.
  img: ({ src, alt }) => {
    const url = typeof src === 'string' ? src : '';
    const label = alt === undefined || alt === '' ? url : alt;
    return url ? <ExternalLink href={url}>{label}</ExternalLink> : label;
  },
  span: ({ children, ...props }) => {
    // Only `remarkMentions` makes spans with `data-mention`; the sanitizer keeps nothing else on them.
    const attributes = props as Record<string, unknown>;
    const kind = attributes['data-mention'];
    if (kind === 'user' || kind === 'here') {
      const userId = attributes['data-user-id'];
      return <Mention kind={kind} userId={typeof userId === 'string' ? userId : undefined} />;
    }
    // Only `remarkCitations` makes these.
    const n = Number(attributes[CITATION_ATTRIBUTE]);
    if (n > 0) return <Citation n={n}>{children}</Citation>;
    return <span>{children}</span>;
  },
  pre: ({ children }) => (
    <pre className="my-2 max-h-96 overflow-auto rounded-md bg-sunken p-3 text-xs leading-relaxed last:mb-0 [&>code]:bg-transparent [&>code]:p-0 [&>code]:text-inherit [&>code]:break-normal">
      {children}
    </pre>
  ),
  code: ({ className, children }) => (
    <code
      className={cn(
        'rounded bg-sunken px-1.5 py-0.5 font-mono text-[0.875em] break-all',
        className,
      )}
    >
      {children}
    </code>
  ),
};

/** With `links="none"`: a second net under `remarkPlainLinks`, which leaves only footnote links. */
const plainLinkComponents: Components = {
  ...markdownComponents,
  a: (props) =>
    props.href?.startsWith('#') ? <MarkdownLink {...props} /> : <span>{props.children}</span>,
  img: ({ alt }) => alt,
};

/** A `[plugin, options]` pair as `PluggableList` takes it. */
function taskMentionsPlugin(options: TaskMentions): [typeof remarkTaskMentions, TaskMentions] {
  return [remarkTaskMentions, options];
}

function citationsPlugin(
  numbers: ReadonlySet<number>,
): [typeof remarkCitations, ReadonlySet<number>] {
  return [remarkCitations, numbers];
}

function Markdown({
  content,
  className,
  links = 'all',
  citations,
  softBreaks = false,
  mentions = false,
  taskMentions,
}: MarkdownProps) {
  // Footnote ids must be unique on a page that shows many messages, each with its own `[^1]`.
  const idPrefix = `${useId()}-`;
  const renderTaskMention = taskMentions?.render;
  const components = useMemo<Components>(() => {
    if (links === 'none') return plainLinkComponents;
    return renderTaskMention
      ? { ...markdownComponents, a: linkComponent(renderTaskMention) }
      : markdownComponents;
  }, [links, renderTaskMention]);

  const markdown = (
    <div data-slot="markdown" className={cn('min-w-0 text-body-s leading-5', className)}>
      <ReactMarkdown
        remarkPlugins={[
          remarkGfm,
          remarkLinkedImages,
          remarkLimitDepth,
          // After the depth limit, which reads the source by its nodes' offsets.
          ...(links === 'none' ? [remarkPlainLinks] : []),
          // After the links are gone: a planted `[2]: https://…` makes a link of `[2]`.
          ...(citations ? [citationsPlugin(citations.numbers)] : []),
          // After the depth limit, which prints over-deep subtrees back as source and knows no
          // mention nodes.
          ...(mentions ? [remarkMentions] : []),
          // After the depth limit: it cuts by source offsets, and mention links have none.
          ...(taskMentions ? [taskMentionsPlugin(taskMentions)] : []),
          // After the depth limit: it turns over-deep subtrees back into source text, newlines
          // included, which would drop break nodes made earlier.
          ...(softBreaks ? [remarkSoftBreaks] : []),
        ]}
        remarkRehypeOptions={{ clobberPrefix: '' }}
        rehypePlugins={[
          [
            rehypeSanitize,
            {
              ...defaultSchema,
              // The sanitizer puts this prefix on every id, so an id cannot shadow page globals.
              clobberPrefix: idPrefix,
              protocols: { ...defaultSchema.protocols, href: ['http', 'https', 'mailto'] },
              attributes: {
                ...defaultSchema.attributes,
                // The task-mention marker on links, and nothing more.
                a: [...(defaultSchema.attributes?.a ?? []), TASK_KEY_PROPERTY],
                span: [
                  ...(defaultSchema.attributes?.span ?? []),
                  ['dataMention', 'user', 'here'],
                  'dataUserId',
                  CITATION_PROPERTY,
                ],
              },
            },
          ],
        ]}
        // Runs after the sanitizer: point in-document links at the prefixed ids.
        urlTransform={(url) =>
          url.startsWith('#') ? `#${idPrefix}${url.slice(1)}` : defaultUrlTransform(url)
        }
        components={components}
      >
        {mentions ? prepareMentionSource(content) : content}
      </ReactMarkdown>
    </div>
  );

  return citations ? (
    <CitationsProvider render={citations.render}>{markdown}</CitationsProvider>
  ) : (
    markdown
  );
}

export {
  Markdown,
  type MarkdownCitations,
  type MarkdownProps,
  type TaskMention,
  type TaskMentions,
};
