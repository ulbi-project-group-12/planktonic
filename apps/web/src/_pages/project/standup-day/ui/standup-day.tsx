'use client';

import Link from 'next/link';
import { useLocale, useTranslations } from 'next-intl';
import { useQueryClient } from '@tanstack/react-query';
import { useMemo, useRef, useState } from 'react';
import { MessageRow } from '@/entities/message';
import {
  formatStandupDate,
  isStandupRunRefused,
  standupSummaryKey,
  standupThreadKeys,
  useStandupRun,
  useStandupThread,
} from '@/entities/standup';
import { useWorkspaceMembers } from '@/entities/workspace';
import {
  getApiErrorCode,
  getSessionStamp,
  getStandupGetRunQueryKey,
  hasApiStatus,
  rereadUnconfirmed,
  type StandupRun,
  useAuthMe,
  useUnconfirmed,
} from '@/shared/api';
import { routes } from '@/shared/config';
import {
  Alert,
  Conceal,
  type MentionDirectory,
  MentionsProvider,
  Spinner,
  Typography,
  UnconfirmedNotice,
} from '@/shared/ui';
import { useLiveStandupDay } from '../model/live-day';
import { AnswerStandupForm } from './answer-standup-form';
import { StandupParticipants } from './standup-participants';
import { StandupSummaryBlock } from './standup-summary';
import { UnsentAnswer } from './unsent-answer';

interface StandupDayProps {
  workspaceSlug: string;
  projectKey: string;
  localDate: string;
  /** The AI assistant is switched on for this deployment, as on the channel page (UL-405). */
  aiAssistant?: boolean;
}

const columnClass = 'mx-auto flex w-full max-w-2xl flex-col gap-6 p-8';

/**
 * One standup day (UL-375): the questions asked that day and the answers in its thread. The
 * answers come from the thread `GET` of the channel, so they keep the channel's own access check.
 * Since a reconnect that no read of the day has followed the page keeps its place and is not in view,
 * except for the person's unsent text (UL-1126). The thread and the summary have reads of their own.
 */
export function StandupDay({
  workspaceSlug,
  projectKey,
  localDate,
  aiAssistant = false,
}: StandupDayProps) {
  const t = useTranslations('project.standupDay');
  const tStandups = useTranslations('project.standups');
  const locale = useLocale();
  const run = useStandupRun(workspaceSlug, projectKey, localDate);
  const thread = useStandupThread(run.data);
  // The day's own read may have failed meanwhile; what was read of a closed channel goes anyway.
  const isChannelClosed = getApiErrorCode(thread.error)?.code === 'channel.not_found';
  useLiveStandupDay({ workspaceSlug, projectKey, localDate });
  const queryClient = useQueryClient();
  const dayKey = getStandupGetRunQueryKey(workspaceSlug, projectKey, localDate);
  const unconfirmed = useUnconfirmed([dayKey]);
  const { isHidden } = unconfirmed;
  /** One press for the whole page: its other parts have most often failed with the day. */
  const retry = () => {
    rereadUnconfirmed(queryClient, [
      dayKey,
      ...(run.data ? standupThreadKeys(run.data) : []),
      standupSummaryKey(workspaceSlug, projectKey, localDate),
    ]);
  };
  // A refusal takes the day out of the cache. Its ids still tell which unsent text is of this day.
  const [lastRead, setLastRead] = useState({ url: dayKey[0], run: run.data });
  if (run.data && run.data !== lastRead.run) setLastRead({ url: dayKey[0], run: run.data });
  const readBefore = lastRead.url === dayKey[0] ? lastRead.run : undefined;
  const back = routes.projectStandups(workspaceSlug, projectKey);
  // Where the focus goes when the form disappears from under it.
  const backRef = useRef<HTMLAnchorElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const focusHeading = () => {
    headingRef.current?.focus();
  };
  // The day whose summary a support session was refused, and in whose session: the api writes an
  // audit record for each refusal, so nothing asks again while this page is open.
  const [refusedSummary, setRefusedSummary] = useState<string | null>(null);
  const summaryKeyNow = `${localDate} ${getSessionStamp()}`;

  if (run.isPending) {
    return (
      <main className={columnClass} role="status" aria-label={t('loading')}>
        <Spinner size="m" />
      </main>
    );
  }

  // A failed re-read (lost connection) keeps the page and what is typed in it; a day the reader
  // may no longer see does not.
  if (!run.data || isStandupRunRefused(run.error)) {
    return (
      <main className={columnClass}>
        <Alert
          palette="danger"
          title={
            !hasApiStatus(run.error, 404)
              ? t('loadFailed')
              : getApiErrorCode(run.error)?.code === 'project.not_found'
                ? tStandups('notFound')
                : t('notFound')
          }
        />
        {/* Access lost: only the reader's own unsent text of a day read before stays, to copy. */}
        {readBefore ? (
          <UnsentAnswer run={readBefore} onGone={() => backRef.current?.focus()} />
        ) : null}
        <Link ref={backRef} href={back}>
          {t('backToStandup')}
        </Link>
      </main>
    );
  }

  return (
    <main className={columnClass}>
      <Link href={back}>{t('backToStandup')}</Link>
      <Typography as="h1" size="h3" ref={headingRef} tabIndex={-1}>
        {formatStandupDate(run.data.localDate, locale)}
      </Typography>
      {/* Always there: a live region that appears already filled is not reliably announced. */}
      <p role="status" className="sr-only">
        {isHidden
          ? t(unconfirmed.isFailed && !unconfirmed.isReading ? 'loadFailed' : 'loading')
          : null}
      </p>
      <Conceal isConcealed={isHidden} className="relative flex flex-col gap-6">
        {isHidden ? (
          // In place of the questions, which hold no text of the person, so nothing moves. In view
          // however far the page is scrolled.
          <div className="pointer-events-none absolute inset-0 z-10">
            <div className="pointer-events-auto sticky top-2 flex max-h-[50dvh] flex-col rounded-xl border border-line bg-surface p-2">
              <UnconfirmedNotice
                unconfirmed={{ ...unconfirmed, retry }}
                loading={t('loading')}
                failed={t('loadFailed')}
                className="min-h-0"
                onFocusLost={focusHeading}
              />
            </div>
          </div>
        ) : null}
        <section className="flex flex-col gap-2" aria-labelledby="standup-day-questions">
          <Typography as="h2" size="h4" id="standup-day-questions">
            {t('questions')}
          </Typography>
          <ol className="list-decimal pl-6">
            {run.data.questions.map((question) => (
              <li key={question.id}>{question.text}</li>
            ))}
          </ol>
        </section>
        {/* Keyed by the day: what one day's form holds must not show up on another. */}
        <AnswerStandupForm
          key={run.data.id}
          workspaceSlug={workspaceSlug}
          projectKey={projectKey}
          run={run.data}
          isWaiting={isHidden}
          onGone={focusHeading}
        />
        <section className="flex flex-col gap-3" aria-labelledby="standup-day-answers">
          <Typography as="h2" size="h4" id="standup-day-answers">
            {t('answers')}
          </Typography>
          {/* Under the form, so that a name in the lists cannot move its buttons. */}
          {run.data.participation && !isChannelClosed && (
            <StandupParticipants key={run.data.id} {...run.data.participation} />
          )}
          <StandupAnswers
            workspaceSlug={workspaceSlug}
            projectKey={projectKey}
            run={run.data}
            thread={thread}
            isDayHidden={isHidden}
          />
        </section>
        {/* Last, so that nothing of it moves the form; not before the answers, which would push it.
          Only for a reader of the answers, whose text it is (UL-408). */}
        {aiAssistant &&
          run.data.channelId !== null &&
          run.data.threadRootId !== null &&
          !isChannelClosed &&
          !thread.isPending &&
          !isStandupRunRefused(thread.error) &&
          refusedSummary !== summaryKeyNow && (
            <StandupSummaryBlock
              // Not the bare id: the form above has that key, and they are siblings.
              key={`summary-${run.data.id}`}
              workspaceSlug={workspaceSlug}
              projectKey={projectKey}
              localDate={run.data.localDate}
              onGone={focusHeading}
              onSupportSession={() => {
                setRefusedSummary(summaryKeyNow);
              }}
            />
          )}
      </Conceal>
    </main>
  );
}

interface StandupAnswersProps {
  workspaceSlug: string;
  projectKey: string;
  run: StandupRun;
  thread: ReturnType<typeof useStandupThread>;
  /** The whole page says so then: one notice is enough. */
  isDayHidden: boolean;
}

function StandupAnswers({
  workspaceSlug,
  projectKey,
  run,
  thread,
  isDayHidden,
}: StandupAnswersProps) {
  const t = useTranslations('project.standupDay');
  const { channelId, threadRootId } = run;
  const visible = channelId !== null && threadRootId !== null;
  const unconfirmed = useUnconfirmed(standupThreadKeys(run));
  const linkRef = useRef<HTMLAnchorElement>(null);
  const members = useWorkspaceMembers(workspaceSlug, visible);
  const names = useMemo(
    () => new Map((members.data ?? []).map((member) => [member.userId, member.name])),
    [members.data],
  );

  const me = useAuthMe();
  const directory = useMemo<MentionDirectory>(
    () => ({
      currentUserId: me.data?.id,
      nameOf: (userId) => names.get(userId.toLowerCase()),
    }),
    [me.data?.id, names],
  );

  if (!visible) return <Typography color="text-secondary">{t('answersHidden')}</Typography>;

  let content;
  if (thread.isPending) {
    content = (
      <div role="status" aria-label={t('loading')}>
        <Spinner size="m" />
      </div>
    );
  } else if (!thread.data || isStandupRunRefused(thread.error)) {
    // A failed re-read keeps the answers on screen, unless the channel is closed to the reader now.
    content = <Alert palette="danger" title={t('answersFailed')} />;
  } else {
    // Deleted answers are left out, as in the day's count.
    const answers = thread.data.replies.filter((reply) => reply.deletedAt === null);
    content =
      answers.length === 0 ? (
        <Typography color="text-secondary">{t('noAnswers')}</Typography>
      ) : (
        <>
          {/* The rows of the thread itself, so task keys and links look as in any message. */}
          <MentionsProvider value={directory}>
            <ul className="flex flex-col gap-1">
              {answers.map((reply) => (
                <li key={reply.id}>
                  <MessageRow
                    message={reply}
                    authorName={names.get(reply.authorId) ?? t('unknownAuthor')}
                    workspaceSlug={workspaceSlug}
                    projectKey={projectKey}
                  />
                </li>
              ))}
            </ul>
          </MentionsProvider>
          {thread.data.hasMore && (
            <Typography color="text-secondary">{t('moreInThread')}</Typography>
          )}
        </>
      );
  }

  const isNoticeShown = unconfirmed.isHidden && !isDayHidden && thread.data !== undefined;
  return (
    <>
      {/* Above the answers, so that one that arrives does not move it. */}
      <Link ref={linkRef} href={routes.channel(workspaceSlug, channelId, { thread: threadRootId })}>
        {t('openThread')}
      </Link>
      <p role="status" className="sr-only">
        {isNoticeShown
          ? t(unconfirmed.isFailed && !unconfirmed.isReading ? 'answersFailed' : 'loadingAnswers')
          : null}
      </p>
      {/* As high as the notice also without it: the summary below keeps its place. */}
      <Conceal isConcealed={unconfirmed.isHidden} className="relative min-h-15">
        {isNoticeShown ? (
          <div className="pointer-events-none absolute inset-0 z-10">
            <div className="pointer-events-auto sticky top-2 flex max-h-[50dvh] flex-col">
              <UnconfirmedNotice
                unconfirmed={unconfirmed}
                loading={t('loadingAnswers')}
                failed={t('answersFailed')}
                className="min-h-0 bg-app"
                onFocusLost={() => {
                  linkRef.current?.focus({ preventScroll: true });
                }}
              />
            </div>
          </div>
        ) : null}
        {content}
      </Conceal>
    </>
  );
}
