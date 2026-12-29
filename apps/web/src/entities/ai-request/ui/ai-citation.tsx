import NextLink from 'next/link';
import { useTranslations } from 'next-intl';
import type { AiSourceType } from '@app/contracts';
import { cn } from '@/shared/lib';
import type { CitationView } from '../model/citation-view';

const typeKeys = {
  MESSAGE: 'source.message',
  TASK: 'source.task',
  DECISION: 'source.decision',
  STANDUP_ANSWER: 'source.standupAnswer',
} as const satisfies Record<AiSourceType, string>;

interface AiCitationProps {
  citation: CitationView;
  /** The source was opened in this tab. */
  onNavigate?: () => void;
}

// One box in every state: a source that is lost on a later read moves nothing around its mark.
const markClassName =
  'relative mx-0.5 inline-block min-w-5 rounded border px-1 text-center text-micro font-medium';

/** The number of a source in the text: a link while the source can be opened. */
export function AiCitationMark({ citation, onNavigate }: AiCitationProps) {
  const t = useTranslations('ai.answer');
  const { n } = citation;
  if (citation.state !== 'available') {
    const what = t(citation.state === 'deleted' ? 'markDeleted' : 'markNoAccess');
    return (
      <span
        data-slot="ai-citation-mark"
        className={cn(markClassName, 'border-dashed border-line-strong text-fg-muted')}
      >
        <span aria-hidden>{n}</span>
        <span className="sr-only">{t('mark', { n, what })}</span>
      </span>
    );
  }
  return (
    <NextLink
      data-slot="ai-citation-mark"
      href={citation.href}
      // A list of sources must not ask for a page per source just by being drawn.
      prefetch={false}
      onNavigate={onNavigate}
      aria-label={t('mark', { n, what: t(typeKeys[citation.type]) })}
      className={cn(
        markClassName,
        'border-transparent bg-brand-subtle text-brand-text outline-none hover:underline focus-visible:ring-3 focus-visible:ring-brand-ring',
      )}
    >
      {n}
    </NextLink>
  );
}

/** What a source is, in the list under the answer. The excerpt is plain text, never Markdown. */
export function AiCitationRow({ citation, onNavigate }: AiCitationProps) {
  const t = useTranslations('ai.answer');
  if (citation.state !== 'available') {
    return (
      <span className="text-fg-muted">
        {t(citation.state === 'deleted' ? 'deleted' : 'noAccess')}
      </span>
    );
  }
  return (
    <NextLink
      href={citation.href}
      prefetch={false}
      onNavigate={onNavigate}
      className="line-clamp-2 rounded-sm wrap-anywhere text-fg-secondary outline-none hover:underline focus-visible:ring-3 focus-visible:ring-brand-ring"
    >
      <span className="font-medium text-brand-text">{t(typeKeys[citation.type])}</span>{' '}
      {citation.excerpt}
    </NextLink>
  );
}
