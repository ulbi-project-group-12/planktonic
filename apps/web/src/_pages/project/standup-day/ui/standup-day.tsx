'use client';

import Link from 'next/link';
import { useLocale, useTranslations } from 'next-intl';
import { useMemo } from 'react';
import { formatStandupDate, useStandupRun } from '@/entities/standup';
import { useWorkspaceMembers } from '@/entities/workspace';
import { getApiErrorCode, hasApiStatus, type StandupRun, useThreadsList } from '@/shared/api';
import { routes } from '@/shared/config';
import { Alert, Markdown, Spinner, Typography } from '@/shared/ui';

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

  if (run.isPending) {
    return (
      <main className={columnClass} role="status" aria-label={t('loading')}>
        <Spinner size="m" />
      </main>
    );
  }

  if (run.isError) {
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
        <Link href={back}>{t('backToStandup')}</Link>
      </main>
    );
  }

  return (
    <main className={columnClass}>
      <Link href={back}>{t('backToStandup')}</Link>
      <Typography as="h1" size="h3">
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
      <section className="flex flex-col gap-3" aria-labelledby="standup-day-answers">
        <Typography as="h2" size="h4" id="standup-day-answers">
          {t('answers')}
        </Typography>
        <StandupAnswers workspaceSlug={workspaceSlug} run={run.data} />
      </section>
    </main>
  );
}

function StandupAnswers({ workspaceSlug, run }: { workspaceSlug: string; run: StandupRun }) {
  const t = useTranslations('project.standupDay');
  const { channelId, threadRootId } = run;
  const visible = channelId !== null && threadRootId !== null;
  const thread = useThreadsList(
    channelId ?? '',
    threadRootId ?? '',
    { limit: String(ANSWERS_LIMIT) },
    { query: { enabled: visible } },
  );
  const members = useWorkspaceMembers(workspaceSlug, visible);
  const names = useMemo(
    () => new Map((members.data ?? []).map((member) => [member.userId, member.name])),
    [members.data],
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
      <ul className="flex flex-col gap-4">
        {answers.map((reply) => (
          <li key={reply.id} className="flex flex-col gap-1">
            <Typography as="span" weight="700">
              {names.get(reply.authorId) ?? t('unknownAuthor')}
            </Typography>
            <Markdown content={reply.body} />
          </li>
        ))}
      </ul>
      {thread.data.hasMore && <Typography color="text-secondary">{t('moreInThread')}</Typography>}
      {threadLink}
    </>
  );
}
