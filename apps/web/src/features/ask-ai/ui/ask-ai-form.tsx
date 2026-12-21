'use client';

import { useTranslations } from 'next-intl';
import { useEffect, useRef, useState, type KeyboardEvent, type SyntheticEvent } from 'react';
import { AI_QUESTION_MAX_LENGTH, AiQuestionSchema } from '@app/contracts';
import { isApiError, useApiErrorText } from '@/shared/api';
import { Button, Textarea } from '@/shared/ui';

interface AskAiFormProps {
  sending: boolean;
  /** Why the last attempt was refused; the question stays in the field. */
  error: unknown;
  onSend: (question: string) => void;
}

export function AskAiForm({ sending, error, onSend }: AskAiFormProps) {
  const t = useTranslations('ai.form');
  const errorText = useApiErrorText();
  const [value, setValue] = useState('');
  const fieldRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    fieldRef.current?.focus();
  }, []);

  const question = AiQuestionSchema.safeParse(value);
  const length = value.trim().length;
  const tooLong = length > AI_QUESTION_MAX_LENGTH;
  // Empty is not worth a message; a null character is the other thing the schema refuses.
  const problem = tooLong
    ? t('tooLong', { max: AI_QUESTION_MAX_LENGTH })
    : !question.success && length > 0
      ? errorText({ code: 'validation.null_character' })
      : undefined;

  const submit = () => {
    if (question.success && !sending) onSend(question.data);
  };
  const onSubmit = (event: SyntheticEvent) => {
    event.preventDefault();
    submit();
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== 'Enter' || !(event.ctrlKey || event.metaKey)) return;
    event.preventDefault();
    submit();
  };

  return (
    <form className="flex flex-col gap-3" onSubmit={onSubmit}>
      <Textarea
        ref={fieldRef}
        label={t('question')}
        placeholder={t('placeholder')}
        value={value}
        onChange={(event) => {
          setValue(event.target.value);
        }}
        onKeyDown={onKeyDown}
        status={problem ? 'error' : 'default'}
        message={problem}
        hint={t('counter', { count: length, max: AI_QUESTION_MAX_LENGTH })}
      />
      {error ? (
        <p role="alert" className="text-danger">
          {isApiError(error) ? errorText(error) : t('notSent')}
        </p>
      ) : null}
      <Button type="submit" className="self-end" loading={sending} disabled={!question.success}>
        {t('submit')}
      </Button>
    </form>
  );
}
