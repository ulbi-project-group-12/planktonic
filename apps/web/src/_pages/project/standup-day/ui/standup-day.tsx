'use client';

import Link from 'next/link';
import { useLocale, useTranslations } from 'next-intl';
import { useMemo, useRef, useState } from 'react';
import { MessageRow } from '@/entities/message';
import {
  formatStandupDate,
  isStandupRunRefused,
  useStandupRun,
  useStandupThread,
} from '@/entities/standup';
import { useWorkspaceMembers } from '@/entities/workspace';
import {
  getApiErrorCode,
  getSessionStamp,
  hasApiStatus,
  type StandupRun,
  useAuthMe,
} from '@/shared/api';
import { routes } from '@/shared/config';
import { Alert, type MentionDirectory, MentionsProvider, Spinner, Typography } from '@/shared/ui';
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
        {run.data ? <UnsentAnswer run={run.data} onGone={() => backRef.current?.focus()} /> : null}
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
    </main>
  );
}

interface StandupAnswersProps {
  workspaceSlug: string;
  projectKey: string;
  run: StandupRun;
  thread: ReturnType<typeof useStandupThread>;
}

function StandupAnswers({ workspaceSlug, projectKey, run, thread }: StandupAnswersProps) {
  const t = useTranslations('project.standupDay');
  const { channelId, threadRootId } = run;
  const visible = channelId !== null && threadRootId !== null;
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

  return (
    <>
      {/* Above the answers, so that one that arrives does not move it. */}
      <Link href={routes.channel(workspaceSlug, channelId, { thread: threadRootId })}>
        {t('openThread')}
      </Link>
      {content}
    </>
  );
}
