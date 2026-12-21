'use client';

import { useTranslations } from 'next-intl';
import { useId, useRef, type SyntheticEvent } from 'react';
import { STANDUP_ANSWER_MAX_LENGTH } from '@app/contracts';
import { Alert, Button, Field, Textarea, Typography } from '@/shared/ui';

/** The answer saved meanwhile, when the typed text was started from an older one. */
export interface AnswerConflict {
  /** `null`: the saved answer was deleted. */
  saved: Readonly<Record<string, string>> | null;
  onUseSaved: () => void;
  onKeepMine: () => void;
}

interface AnswerStandupViewProps {
  questions: readonly { id: string; text: string }[];
  texts: Readonly<Record<string, string>>;
  onChange: (questionId: string, value: string) => void;
  /** Returns the id of the question whose answer keeps the form from being sent. */
  onSubmit: () => string | undefined;
  /** The day takes no answer from this user: only typed text is shown, to copy. */
  closed?: boolean;
  onDiscard?: () => void;
  hasAnswer?: boolean;
  editedInThread?: boolean;
  conflict?: AnswerConflict;
  sending?: boolean;
  tooLongIds?: readonly string[];
  /** Why the last send failed, or why nothing was sent. */
  error?: string;
}

/** The standup answer form in each of its states (UL-373); `AnswerStandupForm` drives it. */
export function AnswerStandupView({
  questions,
  texts,
  onChange,
  onSubmit,
  closed = false,
  onDiscard,
  hasAnswer = false,
  editedInThread = false,
  conflict,
  sending = false,
  tooLongIds = [],
  error,
}: AnswerStandupViewProps) {
  const t = useTranslations('project.standupDay.answerForm');
  const headingId = useId();
  const formRef = useRef<HTMLFormElement>(null);

  const focusField = (questionId?: string) => {
    const selector = questionId === undefined ? 'textarea' : `textarea[name="${questionId}"]`;
    formRef.current?.querySelector<HTMLTextAreaElement>(selector)?.focus();
  };
  // The buttons of a choice go away with it: the focus would fall to the page.
  const choose = (action: () => void) => () => {
    action();
    focusField();
  };

  const submit = (event: SyntheticEvent) => {
    event.preventDefault();
    const invalidId = onSubmit();
    if (invalidId !== undefined) focusField(invalidId);
  };

  return (
    <section className="flex flex-col gap-3" aria-labelledby={headingId}>
      <Typography as="h2" size="h4" id={headingId}>
        {t('title')}
      </Typography>
      {closed ? <Alert palette="info" role="status" title={t('closed')} /> : null}
      {conflict ? (
        <div className="flex flex-col gap-3">
          <Alert
            palette="warning"
            title={t(!conflict.saved ? 'deleted' : editedInThread ? 'editedUnderDraft' : 'changed')}
            description={t('changedHint')}
          />
          {conflict.saved ? (
            <div
              role="group"
              className="border-l-2 border-line pl-3"
              aria-label={t(editedInThread ? 'lastSent' : 'savedVersion')}
            >
              <Typography size="caption" color="text-muted" aria-hidden>
                {t(editedInThread ? 'lastSent' : 'savedVersion')}
              </Typography>
              <dl className="flex flex-col gap-2">
                {questions.map((question) =>
                  conflict.saved?.[question.id] ? (
                    <div key={question.id}>
                      <dt className="text-body-s font-bold wrap-anywhere">{question.text}</dt>
                      <dd className="text-body-s wrap-anywhere whitespace-pre-wrap">
                        {conflict.saved[question.id]}
                      </dd>
                    </div>
                  ) : null,
                )}
              </dl>
            </div>
          ) : null}
          <div className="flex flex-wrap gap-3">
            <Button type="button" variant="secondary" onClick={choose(conflict.onUseSaved)}>
              {t(!conflict.saved ? 'discard' : editedInThread ? 'useLastSent' : 'useSaved')}
            </Button>
            <Button type="button" variant="secondary" onClick={choose(conflict.onKeepMine)}>
              {t('keepMine')}
            </Button>
          </div>
        </div>
      ) : null}
      {editedInThread && !closed ? (
        <Alert palette="warning" role="status" title={t('editedInThread')} />
      ) : null}
      <form ref={formRef} onSubmit={submit} noValidate className="flex flex-col gap-4">
        {questions.map((question) => (
          <Field
            key={question.id}
            label={<span className="wrap-anywhere">{question.text}</span>}
            error={
              tooLongIds.includes(question.id)
                ? t('tooLong', { max: STANDUP_ANSWER_MAX_LENGTH })
                : undefined
            }
          >
            <Textarea
              name={question.id}
              rows={3}
              value={texts[question.id] ?? ''}
              readOnly={closed}
              onChange={(event) => {
                onChange(question.id, event.target.value);
              }}
            />
          </Field>
        ))}
        {error ? <Alert palette="danger" title={t('notSent')} description={error} /> : null}
        <div className="flex flex-wrap justify-end gap-3">
          {onDiscard ? (
            <Button
              type="button"
              variant="secondary"
              onClick={closed ? onDiscard : choose(onDiscard)}
            >
              {t('discard')}
            </Button>
          ) : null}
          {closed ? null : (
            <Button type="submit" loading={sending} disabled={conflict !== undefined}>
              {t(editedInThread ? 'replace' : hasAnswer ? 'save' : 'send')}
            </Button>
          )}
        </div>
      </form>
    </section>
  );
}
