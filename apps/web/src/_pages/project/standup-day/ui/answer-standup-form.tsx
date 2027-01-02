'use client';

import { useLocale, useTranslations } from 'next-intl';
import { useEffect, useRef, useState } from 'react';
import { formatStandupDate, laterAnswer, useSubmitStandupAnswer } from '@/entities/standup';
import {
  getApiIssues,
  getSessionStamp,
  isApiError,
  type StandupRunDetail,
  useApiErrorText,
} from '@/shared/api';
import { toast } from '@/shared/ui/toast';
import { filledAnswers, sameAnswer, textsOf, tooLong } from '../model/answers';
import {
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
  storedBySend,
  useAnswerDraft,
  useSending,
  useSentAnswer,
} from '../model/drafts';
import { AnswerStandupView } from './answer-standup-view';

interface AnswerStandupFormProps {
  workspaceSlug: string;
  projectKey: string;
  run: StandupRunDetail;
  /** No read has confirmed the day since a reconnect: only what is typed is in view (UL-1126). */
  isWaiting?: boolean;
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
  isWaiting = false,
  onGone,
}: AnswerStandupFormProps) {
  const t = useTranslations('project.standupDay.answerForm');
  const tCommon = useTranslations('common');
  const locale = useLocale();
  const errorText = useApiErrorText();
  const submitAnswer = useSubmitStandupAnswer(workspaceSlug, projectKey, run);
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
  // The send that looked failed was stored after all: only its response was lost.
  if (settled && !sending && error !== undefined) setError(undefined);

  useEffect(() => {
    if (settled && !sending) dropAnswerDraft(run.id);
  }, [settled, sending, run.id]);

  // While the day is hidden a draft that says what is saved stays: without it the field would go
  // from under the cursor. It is dropped as soon as the day is back.
  const [touchedIds, setTouchedIds] = useState<readonly string[]>([]);
  const isUntouched = (next: Readonly<Record<string, string>>, from = draft?.base ?? null) =>
    sameBase(from, base) && questions.every(({ id }) => (next[id] ?? '') === (saved[id] ?? ''));
  const isOver = touchedIds.length > 0 && !isWaiting && !sending;
  const isKeptForNothing = isOver && draft !== undefined && isUntouched(draft.texts);
  useEffect(() => {
    if (!isOver) return;
    if (isKeptForNothing) dropAnswerDraft(run.id);
    // eslint-disable-next-line @eslint-react/set-state-in-effect -- together with the store above
    setTouchedIds([]);
  }, [isOver, isKeptForNothing, run.id]);

  if (!run.canAnswer && draft === undefined) return null;

  const change = (questionId: string, value: string) => {
    setError(undefined);
    setTooLongIds((ids) => ids.filter((id) => id !== questionId));
    const next = { ...texts, [questionId]: value };
    const draftBase = draft ? draft.base : base;
    const baseTexts = draft ? draft.baseTexts : saved;
    if (isWaiting) setTouchedIds((ids) => [...ids.filter((id) => id !== questionId), questionId]);
    // Compared as typed: trimming here would take the space out from under the cursor.
    // While a send is on its way, the saved text is about to change: keep what is typed.
    if (isUntouched(next, draftBase) && !isSending(run.id) && !isWaiting) dropAnswerDraft(run.id);
    else setAnswerDraft(run.id, { texts: next, base: draftBase, baseTexts });
  };

  const send = async (answers: ReturnType<typeof filledAnswers>) => {
    const session = getSessionStamp();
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
      if (getSessionStamp() !== session) return;
      // Text typed while the request was on its way was not sent: it stays a draft.
      const current = getAnswerDraft(run.id);
      const rest =
        current && !sameAnswer(questions, current.texts, textsOf(answers)) ? current : undefined;
      // It goes on from what this send stored. If somebody else stored the same text (the answer
      // was deleted and posted again in another tab), it keeps its base and the person is asked.
      const left =
        rest && storedBySend(base, stored)
          ? {
              texts: rest.texts,
              base: { messageId: stored.messageId, version: stored.version },
              baseTexts: textsOf(stored.answers),
            }
          : rest;
      // The form on screen now, which may be a later one than the one that sent.
      const onScreen = shownRun(run.id);
      const later = onScreen && laterAnswer(onScreen.myAnswer, stored, base);
      // The day on screen may already show something later than this response.
      if (onScreen && later === stored) finishSend(run.id, { run: onScreen, answer: stored }, left);
      else if (left) setAnswerDraft(run.id, left);
      else dropAnswerDraft(run.id);
      toast({ title: t(myAnswer ? 'saved' : 'sent') });
    } catch (failure) {
      if (getSessionStamp() !== session) return;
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
      if (getSessionStamp() === session) stopSending(run.id);
    }
  };

  /** Returns the field to point at when nothing is sent because of it. */
  const submit = (): string | undefined => {
    if (isSending(run.id) || stale || isWaiting) return undefined;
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
                setTooLongIds([]);
              },
              onKeepMine: () => {
                setAnswerDraft(run.id, { texts: draft.texts, base, baseTexts: saved });
                setError(undefined);
              },
            }
          : undefined
      }
      sending={sending}
      tooLongIds={tooLongIds}
      error={error}
      isWaiting={isWaiting}
      typedIds={
        draft
          ? questions.flatMap(({ id }) =>
              touchedIds.includes(id) || (texts[id] ?? '') !== (draft.baseTexts[id] ?? '')
                ? [id]
                : [],
            )
          : []
      }
    />
  );
}
