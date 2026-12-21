'use client';

import { useLocale, useTranslations } from 'next-intl';
import { useEffect, useRef, useState } from 'react';
import { formatStandupDate, useSubmitStandupAnswer } from '@/entities/standup';
import { getApiIssues, isApiError, type StandupRunDetail, useApiErrorText } from '@/shared/api';
import { toast } from '@/shared/ui/toast';
import { filledAnswers, sameAnswer, textsOf, tooLong } from '../model/answers';
import {
  answerSessionStamp,
  dropAnswerDraft,
  finishSend,
  forgetSent,
  getAnswerDraft,
  hideRun,
  isSending,
  sameBase,
  setAnswerDraft,
  showRun,
  shownRun,
  startSending,
  stopSending,
  useAnswerDraft,
  useSending,
  useSentAnswer,
} from '../model/drafts';
import { AnswerStandupView } from './answer-standup-view';

interface AnswerStandupFormProps {
  workspaceSlug: string;
  projectKey: string;
  run: StandupRunDetail;
  /** The unsent text of a day that takes no answer was discarded, so the form is gone. */
  onGone?: () => void;
}

/**
 * The caller's answer to one standup day (UL-373). The fields show the saved answer until the user
 * types; the typed text is kept as a draft, and a saved answer that changes under it (another tab,
 * the thread, a deletion) is shown and asked about, never overwritten. Key it by `run.id`.
 */
export function AnswerStandupForm({
  workspaceSlug,
  projectKey,
  run,
  onGone,
}: AnswerStandupFormProps) {
  const t = useTranslations('project.standupDay.answerForm');
  const tCommon = useTranslations('common');
  const locale = useLocale();
  const errorText = useApiErrorText();
  const submitAnswer = useSubmitStandupAnswer(workspaceSlug, projectKey, run, answerSessionStamp);
  const draft = useAnswerDraft(run.id);
  const [error, setError] = useState<string>();
  const [tooLongIds, setTooLongIds] = useState<readonly string[]>([]);
  // Kept by run, and read from the store itself where a render behind would matter.
  const sending = useSending(run.id);
  // A failure that arrives after the person left the day has no form to be shown in.
  const shownRef = useRef(true);
  useEffect(() => {
    shownRef.current = true;
    return () => {
      shownRef.current = false;
    };
  }, []);

  const { questions } = run;
  // Until the day on screen catches up with a send, what that send stored is the saved answer.
  const sent = useSentAnswer(run.id);
  const behind = sent?.run === run;
  const myAnswer = behind ? sent.answer : run.myAnswer;
  const caughtUp = sent !== undefined && !behind;
  useEffect(() => {
    if (caughtUp) forgetSent(run.id);
  }, [caughtUp, run.id]);
  useEffect(() => {
    showRun(run);
  }, [run]);
  useEffect(
    () => () => {
      hideRun(run.id);
    },
    [run.id],
  );
  const saved = textsOf(myAnswer?.answers ?? []);
  const base = myAnswer && { messageId: myAnswer.messageId, version: myAnswer.version };
  const texts = draft?.texts ?? saved;
  // The saved answer is no longer the one the text was typed over.
  const moved = draft !== undefined && !sameBase(draft.base, base);
  // ...but it may say just what the draft says, for example after a response that was lost.
  const settled =
    moved &&
    myAnswer !== null &&
    !myAnswer.editedInThread &&
    sameAnswer(questions, draft.texts, saved);
  // While a send is on its way the change is our own, and so is what looks settled.
  const stale = moved && !settled && !sending;

  useEffect(() => {
    if (settled && !sending) dropAnswerDraft(run.id);
  }, [settled, sending, run.id]);

  if (!run.canAnswer && draft === undefined) return null;

  const change = (questionId: string, value: string) => {
    setError(undefined);
    setTooLongIds((ids) => ids.filter((id) => id !== questionId));
    const next = { ...texts, [questionId]: value };
    const draftBase = draft ? draft.base : base;
    // Compared as typed: trimming here would take the space out from under the cursor.
    const untouched =
      sameBase(draftBase, base) &&
      questions.every(({ id }) => (next[id] ?? '') === (saved[id] ?? ''));
    // While a send is on its way, the saved text is about to change: keep what is typed.
    if (untouched && !isSending(run.id)) dropAnswerDraft(run.id);
    else setAnswerDraft(run.id, { texts: next, base: draftBase });
  };

  const send = async (answers: ReturnType<typeof filledAnswers>) => {
    const session = answerSessionStamp();
    startSending(run.id);
    setError(undefined);
    try {
      const stored = await submitAnswer.mutateAsync({
        slug: workspaceSlug,
        key: projectKey,
        localDate: run.localDate,
        data: { answers, base },
      });
      // Signed out or another account since: nothing here is the sender's any more.
      if (answerSessionStamp() !== session) return;
      // Text typed while the request was on its way was not sent: it stays a draft.
      const current = getAnswerDraft(run.id);
      const left =
        current && !sameAnswer(questions, current.texts, textsOf(answers))
          ? {
              texts: current.texts,
              base: { messageId: stored.messageId, version: stored.version },
            }
          : undefined;
      // The form on screen now, which may be a later one than the one that sent.
      const onScreen = shownRun(run.id);
      if (onScreen) finishSend(run.id, { run: onScreen, answer: stored }, left);
      else if (left) setAnswerDraft(run.id, left);
      else dropAnswerDraft(run.id);
      toast({ title: t(myAnswer ? 'saved' : 'sent') });
    } catch (failure) {
      if (answerSessionStamp() !== session) return;
      const issue = getApiIssues(failure).find((entry) => entry.code !== undefined);
      const reason = isApiError(failure)
        ? errorText(issue?.code ? { code: issue.code, params: issue.params } : failure)
        : tCommon('errors.network');
      setError(reason);
      if (!shownRef.current) {
        toast({
          palette: 'danger',
          title: t('notSentFor', { date: formatStandupDate(run.localDate, locale) }),
          description: reason,
        });
      }
    } finally {
      // A session that ended has cleared the store, and the next one may be sending.
      if (answerSessionStamp() === session) stopSending(run.id);
    }
  };

  /** Returns the field to point at when nothing is sent because of it. */
  const submit = (): string | undefined => {
    if (isSending(run.id) || stale) return undefined;
    const answers = filledAnswers(questions, texts);
    const long = tooLong(questions, texts);
    setTooLongIds(long);
    if (long.length > 0) return long[0];
    if (answers.length === 0) setError(t('empty'));
    else void send(answers);
    return undefined;
  };

  return (
    <AnswerStandupView
      questions={questions}
      texts={texts}
      onChange={change}
      onSubmit={submit}
      closed={!run.canAnswer}
      onDiscard={
        draft && (!stale || !run.canAnswer)
          ? () => {
              dropAnswerDraft(run.id);
              setError(undefined);
              setTooLongIds([]);
              if (!run.canAnswer) onGone?.();
            }
          : undefined
      }
      hasAnswer={myAnswer !== null}
      editedInThread={myAnswer?.editedInThread ?? false}
      conflict={
        stale && run.canAnswer
          ? {
              saved: myAnswer ? saved : null,
              onUseSaved: () => {
                dropAnswerDraft(run.id);
                setError(undefined);
              },
              onKeepMine: () => {
                setAnswerDraft(run.id, { texts: draft.texts, base });
                setError(undefined);
              },
            }
          : undefined
      }
      sending={sending}
      tooLongIds={tooLongIds}
      error={error}
    />
  );
}
