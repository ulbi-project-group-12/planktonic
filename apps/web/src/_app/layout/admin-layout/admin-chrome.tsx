'use client';

import { useTranslations } from 'next-intl';
import { type ReactNode, useLayoutEffect, useRef } from 'react';
import { AdminHiddenContext } from '@/entities/platform-admin';
import { Alert } from '@/shared/ui';
import { AdminModeTimer } from './admin-mode-timer';
import { AdminNav } from './admin-nav';

interface AdminChromeProps {
  children: ReactNode;
  /** Names the period of access: a new one mounts the content anew, so that it is read again. */
  period: string;
  /** The mode's time is over and the api has not confirmed it: the content is not shown. */
  lapsed: boolean;
  onRetry: () => void;
}

/** The admin area's own chrome: the section nav and the Admin Mode deadline. */
export function AdminChrome({ children, period, lapsed, onRetry }: Readonly<AdminChromeProps>) {
  const t = useTranslations('admin.gate');
  const tCommon = useTranslations('common');
  const contentRef = useRef<HTMLDivElement>(null);
  const focusedRef = useRef<HTMLElement | null>(null);
  // Hiding takes the focus off a field; it goes back there, unless the admin moved it since.
  useLayoutEffect(() => {
    if (lapsed) {
      const active = document.activeElement;
      focusedRef.current =
        active instanceof HTMLElement && contentRef.current?.contains(active) ? active : null;
      return;
    }
    if (document.activeElement === document.body) focusedRef.current?.focus();
    focusedRef.current = null;
  }, [lapsed]);
  return (
    <div className="flex min-h-full flex-col">
      <div className="border-border flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b px-6 py-1 desktop-s:px-8">
        <AdminNav />
        <AdminModeTimer />
      </div>
      {lapsed ? (
        <div className="mx-auto w-full max-w-2xl p-8">
          <Alert
            palette="warning"
            title={t('lapsed')}
            description={t('lapsedHint')}
            action={{ label: tCommon('actions.retry'), onClick: onRetry }}
          />
        </div>
      ) : null}
      {/* Hidden, not removed: what was typed stays. `display: none` also keeps the content from
          screen readers and from the browser's search. */}
      <div key={period} ref={contentRef} className="flex flex-1 flex-col" hidden={lapsed}>
        <AdminHiddenContext value={lapsed}>{children}</AdminHiddenContext>
      </div>
    </div>
  );
}
