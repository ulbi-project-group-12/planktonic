'use client';

import { useTranslations } from 'next-intl';
import type { StandupRunDetail } from '@/shared/api';
import { textsOf, unsentIds } from '../model/answers';
import { dropAnswerDraft, useAnswerDraft } from '../model/drafts';
import { AnswerStandupView } from './answer-standup-view';

interface UnsentAnswerProps {
  /** The day as it was read before the refusal. */
  run: StandupRunDetail;
  /** The text was discarded, so nothing is left here. */
  onGone: () => void;
}

/**
 * The reader's own unsent text of a day the api refuses now (UL-373), to copy. Nothing read from
 * the project is shown: no question, no date, no field that only repeats the saved answer.
 */
export function UnsentAnswer({ run, onGone }: UnsentAnswerProps) {
  const t = useTranslations('project.standupDay.answerForm');
  const draft = useAnswerDraft(run.id);
  if (!draft) return null;
  const unsent = unsentIds(
    run.questions,
    draft.texts,
    draft.baseTexts,
    textsOf(run.myAnswer?.answers ?? []),
  );
  if (unsent.length === 0) return null;

  return (
    <AnswerStandupView
      questions={run.questions.flatMap(({ id }, index) =>
        unsent.includes(id) ? [{ id, text: t('unsentLabel', { number: index + 1 }) }] : [],
      )}
      texts={draft.texts}
      onChange={() => undefined}
      onSubmit={() => undefined}
      closed
      onDiscard={() => {
        dropAnswerDraft(run.id);
        onGone();
      }}
    />
  );
}
