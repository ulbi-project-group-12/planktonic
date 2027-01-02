'use client';

import { useFormatter, useTranslations } from 'next-intl';
import { type ReactNode, useCallback, useSyncExternalStore } from 'react';
import { isApiError, useApiErrorText } from '@/shared/api';
import { type RateLimitWait, useSecondsLeft } from '@/shared/lib';
import { quotaReset } from '../model/quota-reset';

const HOUR_S = 3600;
/** The longest waits told in minutes and in hours; the rest is told in days. */
const MINUTES_UP_TO_S = 2 * HOUR_S;
const HOURS_UP_TO_S = 48 * HOUR_S;

const MINUTE_MS = 60_000;
const currentMinute = () => Math.floor(Date.now() / MINUTE_MS) * MINUTE_MS;

/**
 * The time to the minute. While `ticking` it is looked at again every minute and on the way back to
 * the tab: a panel left open passes midnight. Which day that makes is the formatter's to say, so
 * no midnight of a zone, DST or not, is computed here.
 */
function useCurrentMinute(ticking: boolean): number {
  const subscribe = useCallback(
    (onTick: () => void) => {
      if (!ticking) return () => undefined;
      const timer = setInterval(onTick, MINUTE_MS);
      // A sleeping computer runs its timers late.
      document.addEventListener('visibilitychange', onTick);
      return () => {
        clearInterval(timer);
        document.removeEventListener('visibilitychange', onTick);
      };
    },
    [ticking],
  );
  return useSyncExternalStore(subscribe, currentMinute, currentMinute);
}

/** What to say of a question the server did not take, sent from the form or asked again. */
export function useSendFailure(error: unknown, wait: RateLimitWait | null) {
  const t = useTranslations('ai.form');
  const tWait = useTranslations('common.rateLimit');
  const errorText = useApiErrorText();
  const format = useFormatter();
  const seconds = useSecondsLeft(wait);
  const reset = wait === null ? quotaReset(error) : null;
  const now = useCurrentMinute(reset !== null);
  // The refusal is an alert once; how long it lasts changes, so it is a quiet status next to it.
  let errorMessage: string | undefined;
  let waitMessage: ReactNode;
  if (wait !== null) {
    errorMessage = t('rateLimited');
    if (seconds === 0) waitMessage = t('waitOver');
    else if (seconds < 60) {
      // The seconds are for the eyes: a live status would read out each of them. It is told the
      // starting number, or no number when the wait began longer than a minute.
      const start = Math.ceil(wait.ms / 1000);
      waitMessage = (
        <>
          <span aria-hidden>{tWait('retryIn', { seconds })}</span>
          <span className="sr-only">
            {start < 60 ? tWait('retryIn', { seconds: start }) : t('waitSoon')}
          </span>
        </>
      );
    } else if (seconds <= MINUTES_UP_TO_S)
      waitMessage = t('waitMinutes', { minutes: Math.ceil(seconds / 60) });
    else if (seconds <= HOURS_UP_TO_S)
      waitMessage = t('waitHours', { hours: Math.ceil(seconds / HOUR_S) });
    else waitMessage = t('waitDays', { days: Math.ceil(seconds / (24 * HOUR_S)) });
  } else if (error) {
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
