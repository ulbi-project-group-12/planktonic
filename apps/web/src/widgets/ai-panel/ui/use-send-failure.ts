'use client';

import { useFormatter, useTranslations } from 'next-intl';
import { useSyncExternalStore } from 'react';
import { isApiError, useApiErrorText } from '@/shared/api';
import { quotaReset } from '../model/quota-reset';
import { useSecondsLeft, type RateLimitWait } from '../model/rate-limit-wait';

const HOUR_S = 3600;
/** The longest waits told in minutes and in hours; the rest is told in days. */
const MINUTES_UP_TO_S = 2 * HOUR_S;
const HOURS_UP_TO_S = 48 * HOUR_S;

/** The time to the minute, read at each render: the panel may stay open past midnight. */
const currentMinute = () => Math.floor(Date.now() / 60_000) * 60_000;
const noSubscription = () => () => undefined;

/** What to say of a question the server did not take, sent from the form or asked again. */
export function useSendFailure(error: unknown, wait: RateLimitWait | null) {
  const t = useTranslations('ai.form');
  const errorText = useApiErrorText();
  const format = useFormatter();
  const seconds = useSecondsLeft(wait);
  const now = useSyncExternalStore(noSubscription, currentMinute, currentMinute);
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
    const reset = quotaReset(error);
    if (reset) {
      // In the viewer's zone, which the provider sets: the day is named when it is not today.
      const today = format.dateTime(reset.at, 'date') === format.dateTime(now, 'date');
      const time = format.dateTime(reset.at, today ? 'time' : 'dateTime');
      errorMessage = t(`limit.${reset.limit}`, { time });
    } else {
      errorMessage = isApiError(error) ? errorText(error) : t('notSent');
    }
  }
  return { errorMessage, waitMessage, waiting: seconds > 0 };
}
