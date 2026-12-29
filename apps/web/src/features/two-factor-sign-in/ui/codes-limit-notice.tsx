'use client';

import { useTranslations } from 'next-intl';
import { useEffect, useState } from 'react';
import { cn } from '@/shared/lib';
import { Alert } from '@/shared/ui';

const TWO_HOURS = 7_200;

/** The widest wait the notice can word, for the room it holds: three digits, long plural form. */
const WIDEST_MINUTES = 104;

/**
 * The daily limit of authenticator codes (UL-924), counting down to `until` (epoch ms) by the
 * clock, so a tab that slept is right when it wakes.
 *
 * It stands above the buttons and changes by itself, so it must not move them (UL-836): it holds
 * the room of its widest wording, and turns invisible at the end instead of leaving. The next
 * submit removes it.
 */
export function CodesLimitNotice({ until }: { until: number }) {
  const t = useTranslations('auth');
  const [now, setNow] = useState(() => Date.now());
  // An alert only until it has been read out: a live region would repeat every changed minute.
  const [announced, setAnnounced] = useState(false);
  const seconds = Math.ceil((until - now) / 1000);
  const over = seconds <= 0;

  useEffect(() => {
    if (over) return;
    // The role goes a second before the text may change, never in the same update.
    const timer = window.setInterval(() => {
      if (announced) setNow(Date.now());
      else setAnnounced(true);
    }, 1000);
    return () => {
      window.clearInterval(timer);
    };
  }, [announced, over]);

  return (
    <div className="grid tabular-nums *:col-start-1 *:row-start-1">
      <div aria-hidden="true" className="invisible">
        <Alert
          palette="warning"
          role={null}
          title={t('login.twoFactor.limited')}
          description={t('login.twoFactor.limitedMinutes', { minutes: WIDEST_MINUTES })}
        />
      </div>
      <Alert
        palette="warning"
        role={announced ? null : 'alert'}
        className={cn(over && 'invisible')}
        title={t('login.twoFactor.limited')}
        description={
          seconds < TWO_HOURS
            ? t('login.twoFactor.limitedMinutes', { minutes: Math.max(1, Math.ceil(seconds / 60)) })
            : t('login.twoFactor.limitedHours', { hours: Math.ceil(seconds / 3600) })
        }
      />
    </div>
  );
}
