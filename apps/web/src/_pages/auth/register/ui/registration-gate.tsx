'use client';

import { useTranslations } from 'next-intl';
import { type ReactNode, useState, useSyncExternalStore } from 'react';
import { readPendingInvite } from '@/shared/config';
import { Alert, Skeleton } from '@/shared/ui';

/** What stands in place of the registration form. The way to sign in stays below it. */
export function RegistrationNote({ reason }: { reason: 'closed' | 'inviteOnly' }) {
  const t = useTranslations('auth.register');
  return (
    <Alert
      palette="info"
      // Ordinary content of the page; `InviteOnly` keeps the live region around it.
      role={null}
      title={t(`${reason}.title`)}
      description={t(`${reason}.description`)}
    />
  );
}

const hasPendingInvite = () => readPendingInvite() !== undefined;

/** The link may be opened in another tab while the note is read here. */
function onInviteChange(notify: () => void) {
  window.addEventListener('storage', notify);
  return () => {
    window.removeEventListener('storage', notify);
  };
}

/**
 * Registration by invitation only: `children` when this browser keeps an invitation, else the
 * note. Only the browser knows which, so the server sends neither: no form flashes and leaves.
 * Whether the invitation still works is for the api to say, on the registration itself.
 */
export function InviteOnly({ children }: { children: ReactNode }) {
  const t = useTranslations('auth.register');
  // `undefined` on the server and while hydrating.
  const invited = useSyncExternalStore(onInviteChange, hasPendingInvite, () => undefined);
  const [shown, setShown] = useState(false);
  // A form once shown stays with what was typed, also when the kept invitation is gone.
  if (invited && !shown) setShown(true);

  if (invited || shown) return children;
  return (
    <div role="status">
      {invited === undefined ? (
        <div className="flex flex-col gap-5">
          <span className="sr-only">{t('checking')}</span>
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-10 w-full" />
        </div>
      ) : (
        <RegistrationNote reason="inviteOnly" />
      )}
    </div>
  );
}
