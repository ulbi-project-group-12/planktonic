'use client';

import { useTranslations } from 'next-intl';
import { useEffect, useRef, type KeyboardEvent, type ReactNode, type SyntheticEvent } from 'react';
import { AI_QUESTION_MAX_LENGTH, AiQuestionSchema } from '@app/contracts';
import { isApiError, useApiErrorText } from '@/shared/api';
import { Button, Textarea } from '@/shared/ui';
import { PanelScroll } from './panel-scroll';
import { focusIfLost } from '../model/focus-if-lost';
import { useSecondsLeft, type RateLimitWait } from '../model/rate-limit-wait';

const HOUR_S = 3600;
/** The longest waits told in minutes and in hours; the rest is told in days. */
const MINUTES_UP_TO_S = 2 * HOUR_S;
const HOURS_UP_TO_S = 48 * HOUR_S;

interface AskAiFormProps {
  /** The way back to earlier questions, above the field; it scrolls with it. */
  earlier?: ReactNode;
  value: string;
  onChange: (value: string) => void;
  sending: boolean;
  /** Why the last attempt was refused; the question stays in the field. */
  error: unknown;
  /** Set while a rate limit is the reason. */
  wait: RateLimitWait | null;
  onSend: (question: string) => void;
}

export function AskAiForm({
  earlier,
  value,
  onChange,
  sending,
  error,
  wait,
  onSend,
}: AskAiFormProps) {
  const t = useTranslations('ai.form');
  const errorText = useApiErrorText();
  const fieldRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    fieldRef.current?.focus();
  }, []);

  const seconds = useSecondsLeft(wait);
  const waiting = seconds > 0;
  // The refusal is an alert once; how long it lasts changes, so it is a quiet status next to it.
  let errorMessage: string | undefined;
  let waitMessage: string | undefined;
  if (wait !== null) {
    errorMessage = t('rateLimited');
    if (seconds === 0) waitMessage = t('waitOver');
    else if (seconds < 60) waitMessage = t('waitSoon');
    else if (seconds <= MINUTES_UP_TO_S)
      waitMessage = t('waitMinutes', { minutes: Math.ceil(seconds / 60) });
    else if (seconds <= HOURS_UP_TO_S)
      waitMessage = t('waitHours', { hours: Math.ceil(seconds / HOUR_S) });
    else waitMessage = t('waitDays', { days: Math.ceil(seconds / (24 * HOUR_S)) });
  } else if (error) {
    errorMessage = isApiError(error) ? errorText(error) : t('notSent');
  }

  // The Enter that brought the focus here may still be held: its repeats are not typing.
  const enterFromElsewhereRef = useRef(true);
  // The button loses the focus while it is loading; after a refusal the person goes on typing.
  // Not on a touch screen, where the keyboard would open over the message, nor during a wait.
  const wasSendingRef = useRef(sending);
  useEffect(() => {
    const refused = wasSendingRef.current && !sending;
    wasSendingRef.current = sending;
    const field = fieldRef.current;
    if (!refused || waiting || !field) return;
    if (window.matchMedia('(pointer: coarse)').matches) return;
    if (!focusIfLost(field)) return;
    enterFromElsewhereRef.current = true;
    // A second Enter then only adds a line at the end, which is not sent.
    field.setSelectionRange(field.value.length, field.value.length);
  }, [sending, waiting]);

  // On a short screen the message is below the fold. After the focus above, which scrolls too.
  const messagesRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (error || wait) messagesRef.current?.scrollIntoView({ block: 'nearest' });
  }, [error, wait]);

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
    // `onSend` itself refuses a second send.
    if (question.success) onSend(question.data);
  };
  const onSubmit = (event: SyntheticEvent) => {
    event.preventDefault();
    submit();
  };
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (!event.repeat) enterFromElsewhereRef.current = false;
    if (event.key !== 'Enter') return;
    if (event.repeat && enterFromElsewhereRef.current) {
      event.preventDefault();
      return;
    }
    if (!(event.ctrlKey || event.metaKey)) return;
    // The Enter that confirms an IME candidate sends nothing. Safari reports it after
    // compositionend, with isComposing already false and keyCode 229.
    // eslint-disable-next-line @typescript-eslint/no-deprecated -- the only signal Safari gives
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    // Held down, the shortcut would send again after every refusal.
    if (!event.repeat) submit();
  };

  return (
    <form className="flex min-h-0 flex-1 flex-col gap-3" onSubmit={onSubmit}>
      <PanelScroll>
        {earlier}
        <p>{t('hint')}</p>
        <Textarea
          ref={fieldRef}
          label={t('question')}
          placeholder={t('placeholder')}
          value={value}
          onChange={(event) => {
            onChange(event.target.value);
          }}
          onKeyDown={onKeyDown}
          status={problem ? 'error' : 'default'}
          message={problem}
          hint={t('counter', { count: length, max: AI_QUESTION_MAX_LENGTH })}
        />
        <div ref={messagesRef} className="flex flex-col gap-1">
          {errorMessage ? (
            <p role="alert" className="text-danger">
              {errorMessage}
            </p>
          ) : null}
          {/* Always mounted, so that a screen reader hears each change. */}
          <p role="status" className="empty:hidden">
            {waitMessage}
          </p>
        </div>
      </PanelScroll>
      <Button
        type="submit"
        className="self-end"
        loading={sending}
        disabled={!question.success || waiting}
      >
        {t('submit')}
      </Button>
    </form>
  );
}
