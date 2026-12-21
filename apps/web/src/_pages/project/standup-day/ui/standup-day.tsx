'use client';

import Link from 'next/link';
import { useLocale, useTranslations } from 'next-intl';
import { useMemo, useRef } from 'react';
import { MessageRow } from '@/entities/message';
import { formatStandupDate, useStandupRun } from '@/entities/standup';
import { useWorkspaceMembers } from '@/entities/workspace';
import {
  getApiErrorCode,
  hasApiStatus,
  type StandupRun,
  useAuthMe,
  useThreadsList,
} from '@/shared/api';
import { routes } from '@/shared/config';
import { Alert, type MentionDirectory, MentionsProvider, Spinner, Typography } from '@/shared/ui';
import { AnswerStandupForm } from './answer-standup-form';

/** Answers shown on the day page; the rest are read in the thread itself. */
const ANSWERS_LIMIT = 100;

interface StandupDayProps {
  workspaceSlug: string;
  projectKey: string;
  localDate: string;
}

const columnClass = 'mx-auto flex w-full max-w-2xl flex-col gap-6 p-8';

/**
 * One standup day (UL-375): the questions asked that day and the answers in its thread. The
 * answers come from the thread `GET` of the channel, so they keep the channel's own access check.
 */
export function StandupDay({ workspaceSlug, projectKey, localDate }: StandupDayProps) {
  const t = useTranslations('project.standupDay');
  const tStandups = useTranslations('project.standups');
  const locale = useLocale();
  const run = useStandupRun(workspaceSlug, projectKey, localDate);
  const back = routes.projectStandups(workspaceSlug, projectKey);
  // Where the focus goes when the form disappears from under it.
  const headingRef = useRef<HTMLHeadingElement>(null);
  const focusHeading = () => {
    headingRef.current?.focus();
  };

  if (run.isPending) {
    return (
      <main className={columnClass} role="status" aria-label={t('loading')}>
        <Spinner size="m" />
      </main>
    );
  }

  // A failed re-read (lost connection) keeps the page and what is typed in it; a day the reader
  // may no longer see does not.
  if (!run.data || hasApiStatus(run.error, 403) || hasApiStatus(run.error, 404)) {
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
        {/* Access lost: the unsent text of a day read before stays readable, to copy. */}
        {run.data ? (
          <>
            <Typography as="h1" size="h3" ref={headingRef} tabIndex={-1}>
              {formatStandupDate(run.data.localDate, locale)}
            </Typography>
            <AnswerStandupForm
              key={run.data.id}
              workspaceSlug={workspaceSlug}
              projectKey={projectKey}
              run={{ ...run.data, myAnswer: null, canAnswer: false }}
              onGone={focusHeading}
            />
          </>
        ) : null}
        <Link href={back}>{t('backToStandup')}</Link>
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
        <StandupAnswers workspaceSlug={workspaceSlug} projectKey={projectKey} run={run.data} />
      </section>
    </main>
  );
}

interface StandupAnswersProps {
  workspaceSlug: string;
  projectKey: string;
  run: StandupRun;
}

function StandupAnswers({ workspaceSlug, projectKey, run }: StandupAnswersProps) {
  const t = useTranslations('project.standupDay');
  const { channelId, threadRootId } = run;
  const visible = channelId !== null && threadRootId !== null;
  const thread = useThreadsList(
    channelId ?? '',
    threadRootId ?? '',
    { limit: String(ANSWERS_LIMIT) },
    // Answers are rewritten and edited: the cached page is not good enough on a return.
    { query: { enabled: visible, refetchOnMount: 'always' } },
  );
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
  if (thread.isPending) {
    return (
      <div role="status" aria-label={t('loading')}>
        <Spinner size="m" />
      </div>
    );
  }
  if (thread.isError) return <Alert palette="danger" title={t('answersFailed')} />;

  const threadLink = (
    <Link href={routes.channel(workspaceSlug, channelId, { thread: threadRootId })}>
      {t('openThread')}
    </Link>
  );
  // Deleted answers are left out, as in the day's count.
  const answers = thread.data.replies.filter((reply) => reply.deletedAt === null);
  if (answers.length === 0) {
    return (
      <>
        <Typography color="text-secondary">{t('noAnswers')}</Typography>
        {threadLink}
      </>
    );
  }

  return (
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
      {thread.data.hasMore && <Typography color="text-secondary">{t('moreInThread')}</Typography>}
      {threadLink}
    </>
  );
}
