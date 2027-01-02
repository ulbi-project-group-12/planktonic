'use client';

import { useQueryClient } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { type StandupSummary, type StandupSummaryItem } from '@app/contracts';
import {
  AiCitationMark,
  AiCitationRow,
  type CitationView,
  citationView,
  type RateLimitWait,
  rateLimitWait,
  useSendFailure,
} from '@/entities/ai-request';
import {
  isStandupRunRefused,
  standupSummaryKey,
  useGenerateStandupSummary,
  useStandupSummary,
} from '@/entities/standup';
import { recheckAiOffered } from '@/entities/workspace';
import {
  getApiErrorCode,
  getSessionStamp,
  hasApiStatus,
  isApiError,
  useApiErrorText,
  useUnconfirmedState,
} from '@/shared/api';
import { cn } from '@/shared/lib';
import { Alert, Button, Conceal, Typography } from '@/shared/ui';

interface StandupSummaryBlockProps {
  workspaceSlug: string;
  projectKey: string;
  localDate: string;
  /** The block went away with the focus in it. */
  onGone: () => void;
  /** The api refuses this session the summary: it is not to be asked again. */
  onSupportSession: () => void;
}

const SECTIONS = ['progress', 'blockers', 'helpNeeded'] as const;
const LABELS = ['summarize', 'regenerate', 'retry', 'preparing'] as const;

/** Calls `onGone` when the node leaves the page while the focus is inside it. */
function useFocusKeeper(onGone: () => void) {
  const latestRef = useRef(onGone);
  latestRef.current = onGone;
  return useCallback((node: HTMLElement | null) => {
    if (!node) return undefined;
    return () => {
      if (node.contains(document.activeElement)) latestRef.current();
    };
  }, []);
}

/**
 * The text of a refusal of `POST`. It stays until the next press, or until a summary is seen that was
 * made since; a start whose answer was lost, until the summary is seen being made.
 */
function SendFailure({ error, wait }: { error: unknown; wait: RateLimitWait | null }) {
  const t = useTranslations('project.standupDay.summary');
  const { errorMessage, waitMessage } = useSendFailure(error, wait);
  // Only an answer of the api has words of its own; anything else may have started the summary.
  const unanswered = wait === null && error && !isApiError(error);
  // Without an error the refusal is dropped. The wait line stays until the next press, over or not:
  // a line that left by itself would move the links under it.
  const message = !error ? undefined : unanswered ? t('notSent') : errorMessage;
  return (
    <>
      {message ? <Alert palette="danger" className="wrap-anywhere" title={message} /> : null}
      {waitMessage ? (
        <Typography color="text-secondary" role="status">
          {waitMessage}
        </Typography>
      ) : null}
    </>
  );
}

/**
 * The AI summary of the day (UL-408), one for everybody who reads the answers. Plain text of a model:
 * nothing in it leads anywhere but the sources the api returned.
 */
export function StandupSummaryBlock({
  workspaceSlug,
  projectKey,
  localDate,
  onGone,
  onSupportSession,
}: StandupSummaryBlockProps) {
  const t = useTranslations('project.standupDay.summary');
  const headingId = useId();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const sectionRef = useFocusKeeper(onGone);
  const contentRef = useFocusKeeper(() => headingRef.current?.focus());
  const summary = useStandupSummary(workspaceSlug, projectKey, localDate, { enabled: true });
  const queryClient = useQueryClient();
  const generate = useGenerateStandupSummary((error, slug) => {
    recheckAiOffered(queryClient, slug, error);
  });
  const [wait, setWait] = useState<RateLimitWait | null>(null);
  // The reader pressed and has not seen the end of it.
  const [asked, setAsked] = useState(false);
  const [sawPending, setSawPending] = useState(false);
  // A read of a failed query has no error while it runs: the last one stands until data comes.
  const [lastError, setLastError] = useState<unknown>(null);
  const { data } = summary;
  const status = data?.status;
  if (summary.error && summary.error !== lastError) setLastError(summary.error);
  if (data && lastError) setLastError(null);
  if (data?.status === 'PENDING' && !sawPending) setSawPending(true);
  if (asked && (data?.status === 'READY' || data?.status === 'ERROR')) setAsked(false);
  const failure: unknown = data ? null : (summary.error ?? lastError);
  const { waiting } = useSendFailure(generate.error, wait);
  // No read has confirmed it in time since a reconnect (UL-1126). One that fails takes the data.
  const isLate =
    useUnconfirmedState(standupSummaryKey(workspaceSlug, projectKey, localDate)) !== null &&
    data !== undefined;

  const isSupportSession = getApiErrorCode(failure)?.code === 'impersonation.forbidden';
  useEffect(() => {
    if (isSupportSession) onSupportSession();
  }, [isSupportSession, onSupportSession]);

  // A lost answer is no news once the summary is seen being made: the start did arrive.
  const { error: sendError, reset } = generate;
  useEffect(() => {
    if (status === 'PENDING' && sendError && !isApiError(sendError)) reset();
  }, [status, sendError, reset]);
  // No refusal of a start stands above a summary that has been made since. The wait of a rate limit
  // goes on, as the api still refuses: the button stays off and the quiet line says for how long.
  const madeAt = status === 'READY' ? data?.generatedAt : null;
  const madeAtRef = useRef(madeAt);
  useEffect(() => {
    // A summary off the screen for a while is the same one when it comes back.
    if (!madeAt || madeAt === madeAtRef.current) return;
    madeAtRef.current = madeAt;
    if (sendError) reset();
  }, [madeAt, sendError, reset]);

  // Why a press was refused stays to be read, also when the day now has nothing to show or to ask.
  // A 403 or 404 with a code says that the day is not the reader's: nothing of it stays. Except the
  // right to write alone, lost while the answers are still readable: that is said. Should the read
  // be refused as well, the block goes.
  const writeLost =
    hasApiStatus(sendError, 403) && getApiErrorCode(sendError)?.code === 'access.forbidden';
  const explains =
    sendError !== null &&
    (writeLost ||
      !(
        (hasApiStatus(sendError, 403) || hasApiStatus(sendError, 404)) &&
        getApiErrorCode(sendError) !== undefined
      ));

  if (isStandupRunRefused(failure)) return null;
  if (!data && !failure && !writeLost) return null;
  // Nothing to show and nothing to ask: nothing is said, of the channel or of the day.
  if (data?.status === 'NONE' && !data.canGenerate && !explains) return null;

  // The start was stored and not queued: only another press queues it (the api's 503).
  const unqueued =
    status === 'PENDING' && getApiErrorCode(generate.error)?.code === 'service.unavailable';
  const preparing = generate.isPending || (status === 'PENDING' && !unqueued);
  const label =
    failure || isLate
      ? 'retry'
      : preparing
        ? 'preparing'
        : status === 'ERROR' || unqueued
          ? 'retry'
          : data?.sections
            ? 'regenerate'
            : 'summarize';
  // An invisible button keeps its place when there is nothing to press.
  // It stays after a refused press too: a button that is hidden drops the focus.
  const offered = !data || isLate || preparing || unqueued || explains || data.canGenerate;
  // Also during the read that is late: a press gives it up and asks anew.
  const disabled = isLate
    ? false
    : data
      ? preparing || waiting || !(unqueued || data.canGenerate)
      : summary.isFetching;

  const press = () => {
    if (disabled) return;
    if (!data || isLate) {
      void summary.refetch();
      return;
    }
    setWait(null);
    const session = getSessionStamp();
    generate.mutate(
      { slug: workspaceSlug, key: projectKey, localDate },
      {
        onSuccess: () => {
          if (session === getSessionStamp()) setAsked(true);
        },
        onError: (error) => {
          if (session === getSessionStamp()) setWait(rateLimitWait(error));
        },
      },
    );
  };

  // Below a summary's links, what a press came to is out of sight of the button: it is pointed at.
  const saidBelow = (sendError !== null || wait !== null) && Boolean(data?.sections);
  const statusText = isLate
    ? t('checking')
    : preparing
      ? t(data?.sections ? 'preparingNew' : 'preparingStatus')
      : saidBelow
        ? t('seeBelow')
        : status === 'READY' && sawPending
          ? t('ready')
          : '';

  return (
    <section ref={sectionRef} className="flex min-w-0 flex-col gap-3" aria-labelledby={headingId}>
      <Typography as="h2" size="h4" id={headingId} ref={headingRef} tabIndex={-1}>
        {t('title')}
      </Typography>
      <div className="flex flex-col items-start gap-2">
        <Button
          variant="secondary"
          // Not `disabled`: the focus of who pressed it stays.
          aria-disabled={disabled || undefined}
          onClick={press}
          className={cn(
            'h-auto min-h-9 max-w-full px-3 py-1 whitespace-normal wrap-anywhere aria-disabled:cursor-default aria-disabled:opacity-45 desktop-s:h-auto desktop-s:min-h-10',
            !offered && 'invisible',
          )}
        >
          {/* All the labels in one cell: the button is as wide as the widest, in every state. */}
          <span className="grid items-center">
            {LABELS.map((key) => (
              <span
                key={key}
                // The class is enough in a browser; the attribute says the same without styles.
                aria-hidden={key !== label || undefined}
                className={cn('col-start-1 row-start-1', key !== label && 'invisible')}
              >
                {t(key)}
              </span>
            ))}
          </span>
        </Button>
        <Typography color="text-secondary" role="status" className="min-h-[2lh]">
          {statusText}
        </Typography>
      </div>
      {failure ? (
        <Alert palette="danger" className="wrap-anywhere" title={t('loadFailed')} />
      ) : null}
      {data ? (
        <div ref={contentRef} className="flex min-w-0 flex-col gap-3">
          <Conceal isConcealed={isLate} className="flex min-w-0 flex-col gap-3">
            <SummaryContent
              data={data}
              changed={asked && status === 'NONE' && !generate.isPending}
            />
          </Conceal>
        </div>
      ) : null}
      {/* Last in the block, and the block is last on the page: a refusal and its wait move no link
          and no button, neither as they come nor as their words change. */}
      <SendFailure error={generate.error} wait={wait} />
    </section>
  );
}

function SummaryContent({ data, changed }: { data: StandupSummary; changed: boolean }) {
  const t = useTranslations('project.standupDay.summary');
  const errorText = useApiErrorText();
  const sourcesId = useId();
  const { sections, coverage } = data;
  const sources = new Map(
    data.citations.toSorted((a, b) => a.n - b.n).map((source) => [source.n, citationView(source)]),
  );
  return (
    <>
      {changed ? <Typography color="text-secondary">{t('changed')}</Typography> : null}
      {data.status === 'ERROR' ? (
        <Alert
          palette="danger"
          className="wrap-anywhere"
          title={errorText({ code: data.error ?? 'ai.generation_failed' })}
        />
      ) : null}
      {sections ? (
        <>
          {data.stale ? <Typography color="text-secondary">{t('stale')}</Typography> : null}
          {coverage && coverage.covered !== coverage.answers ? (
            <Typography color="text-secondary">{t('coverage', coverage)}</Typography>
          ) : null}
          {SECTIONS.map((name) => (
            <div key={name} className="flex min-w-0 flex-col gap-1">
              <Typography as="h3" size="body" className="font-bold">
                {t(name)}
              </Typography>
              <SummaryPoints points={sections[name]} sources={sources} />
            </div>
          ))}
          {sources.size > 0 ? (
            <div className="min-w-0">
              <Typography as="h3" size="body" className="font-bold" id={sourcesId}>
                {t('sources')}
              </Typography>
              <ol aria-labelledby={sourcesId} className="flex flex-col gap-2">
                {Array.from(sources.values(), (citation) => (
                  // Two lines high in every state, so that a row that changes moves no other.
                  <li key={citation.n} className="flex min-h-10 gap-2 leading-5">
                    <span className="min-w-5 shrink-0 text-right text-fg-muted">{citation.n}</span>
                    <span className="min-w-0">
                      <AiCitationRow citation={citation} />
                    </span>
                  </li>
                ))}
              </ol>
            </div>
          ) : null}
        </>
      ) : null}
    </>
  );
}

function SummaryPoints({
  points,
  sources,
}: {
  points: StandupSummaryItem[];
  sources: ReadonlyMap<number, CitationView>;
}) {
  const t = useTranslations('project.standupDay.summary');
  if (points.length === 0) return <Typography color="text-secondary">{t('empty')}</Typography>;
  return (
    <ul className="list-disc pl-6">
      {points.map((point) => (
        // Replaced as a whole by a read; two points of a section do not say the same.
        <li key={`${point.text}${point.sources.join()}`} className="wrap-anywhere">
          <span className="whitespace-pre-wrap">{point.text}</span>{' '}
          {point.sources.map((n) => {
            const citation = sources.get(n);
            return citation && <AiCitationMark key={n} citation={citation} />;
          })}
        </li>
      ))}
    </ul>
  );
}
