'use client';

import { useTranslations } from 'next-intl';
import { useId, useMemo } from 'react';
import type { AiResult } from '@app/contracts';
import { cn } from '@/shared/lib';
import { Markdown } from '@/shared/ui';
import { citationView } from '../model/citation-view';
import { AiCitationMark, AiCitationRow } from './ai-citation';

interface AiAnswerProps {
  result: Pick<AiResult, 'text' | 'citations'>;
  /** A source was opened in this tab (not in a new one), for example to close a window. */
  onNavigate?: () => void;
  className?: string;
}

/**
 * An answer of the assistant with its sources (UL-403). The text is a model's and may carry what
 * somebody planted in a message, so nothing in it leads anywhere: the only links are the sources
 * the api returned. Each one is shown as the reader may see it now, which a later read can change.
 */
export function AiAnswer({ result, onNavigate, className }: AiAnswerProps) {
  const t = useTranslations('ai.answer');
  const headingId = useId();
  const sources = useMemo(
    () =>
      new Map(
        result.citations
          .toSorted((a, b) => a.n - b.n)
          .map((source) => [source.n, citationView(source)]),
      ),
    [result.citations],
  );

  return (
    <div data-slot="ai-answer" className={cn('flex min-w-0 flex-col gap-3', className)}>
      <Markdown
        content={result.text}
        links="none"
        citations={{
          numbers: new Set(sources.keys()),
          render: (n) => {
            const citation = sources.get(n);
            return citation && <AiCitationMark citation={citation} onNavigate={onNavigate} />;
          },
        }}
      />
      {sources.size > 0 ? (
        <div>
          <h3 id={headingId} className="mb-1 font-bold">
            {t('sources')}
          </h3>
          <ol aria-labelledby={headingId} className="flex flex-col gap-2">
            {Array.from(sources.values(), (citation) => (
              // Two lines high in every state, so that a row that changes moves no other.
              <li key={citation.n} className="flex min-h-10 gap-2 leading-5">
                <span className="min-w-5 shrink-0 text-right text-fg-muted">{citation.n}</span>
                <span className="min-w-0">
                  <AiCitationRow citation={citation} onNavigate={onNavigate} />
                </span>
              </li>
            ))}
          </ol>
        </div>
      ) : null}
    </div>
  );
}
