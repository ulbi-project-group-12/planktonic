'use client';

import { useTranslations } from 'next-intl';
import { useEffect, useRef, useState } from 'react';
import { useSubmitStandupAnswer } from '@/entities/standup';
import { getApiIssues, isApiError, type StandupRunDetail, useApiErrorText } from '@/shared/api';
import { toast } from '@/shared/ui/toast';
import { filledAnswers, sameAnswer, textsOf, tooLong } from '../model/answers';
import {
  dropAnswerDraft,
  getAnswerDraft,
  sameBase,
  setAnswerDraft,
  useAnswerDraft,
} from '../model/drafts';
import { AnswerStandupView } from './answer-standup-view';

interface AnswerStandupFormProps {
  workspaceSlug: string;
  projectKey: string;
  run: StandupRunDetail;
}

/**
 * The caller's answer to one standup day (UL-373). The fields show the saved answer until the user
 * types; the typed text is kept as a draft, and a saved answer that changes under it (another tab,
 * the thread, a deletion) is shown and asked about, never overwritten. Key it by `run.id`.
 */
export function AnswerStandupForm({ workspaceSlug, projectKey, run }: AnswerStandupFormProps) {
  const t = useTranslations('project.standupDay.answerForm');
  const tCommon = useTranslations('common');
  const errorText = useApiErrorText();
  const submitAnswer = useSubmitStandupAnswer(workspaceSlug, projectKey, run);
  const draft = useAnswerDraft(run.id);
  const [error, setError] = useState<string>();
  const [tooLongIds, setTooLongIds] = useState<readonly string[]>([]);
  const [sending, setSending] = useState(false);
  // State lags a render behind: two clicks in one frame must send once.
  const inFlightRef = useRef(false);

  const { questions, myAnswer } = run;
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
  // While a send is on its way the change is our own.
  const stale = moved && !settled && !sending;

  useEffect(() => {
    if (settled) dropAnswerDraft(run.id);
  }, [settled, run.id]);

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
    if (untouched) dropAnswerDraft(run.id);
    else setAnswerDraft(run.id, { texts: next, base: draftBase });
  };

  const send = async () => {
    if (inFlightRef.current || stale) return;
    const answers = filledAnswers(questions, texts);
    const long = tooLong(questions, texts);
    setTooLongIds(long);
    if (long.length > 0) return;
    if (answers.length === 0) {
      setError(t('empty'));
      return;
    }
    inFlightRef.current = true;
    setSending(true);
    setError(undefined);
    try {
      const stored = await submitAnswer.mutateAsync({
        slug: workspaceSlug,
        key: projectKey,
        localDate: run.localDate,
        data: { answers, base },
      });
      // Text typed while the request was on its way was not sent: it stays a draft.
      const current = getAnswerDraft(run.id);
      if (current) {
        if (sameAnswer(questions, current.texts, textsOf(answers))) dropAnswerDraft(run.id);
        else {
          setAnswerDraft(run.id, {
            texts: current.texts,
            base: { messageId: stored.messageId, version: stored.version },
          });
        }
      }
      toast({ title: t(myAnswer ? 'saved' : 'sent') });
    } catch (failure) {
      const issue = getApiIssues(failure).find((entry) => entry.code !== undefined);
      setError(
        isApiError(failure)
          ? errorText(issue?.code ? { code: issue.code, params: issue.params } : failure)
          : tCommon('errors.network'),
      );
    } finally {
      inFlightRef.current = false;
      setSending(false);
    }
  };

  return (
    <AnswerStandupView
      questions={questions}
      texts={texts}
      onChange={change}
      onSubmit={() => void send()}
      closed={!run.canAnswer}
      onDiscard={
        draft && (!stale || !run.canAnswer)
          ? () => {
              dropAnswerDraft(run.id);
              setError(undefined);
              setTooLongIds([]);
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
