'use client';

import { useEffect, useRef, useState } from 'react';
import { Spinner } from '@/shared/ui';
import { takeVerificationToken } from '../model/verification-token';
import { ConfirmEmailCard } from './confirm-email-card';
import { VerifyLinkCard } from './verify-link-card';

type LinkToken =
  { status: 'reading' } | { status: 'present'; token: string } | { status: 'absent' };

/**
 * Without a token in the fragment the address is the "confirm your email" screen; with one — the
 * link page. The fragment exists only in the browser, so it is read after hydration; the key ties
 * the link page to its token: another token in the same address is another attempt, with its own
 * request and its own outcome.
 */
export function VerifyEmailContent() {
  const [link, setLink] = useState<LinkToken>({ status: 'reading' });
  const readRef = useRef(false);

  useEffect(() => {
    // StrictMode runs this twice; the first run already removed the fragment, so a second read
    // would find no token and show the "confirm your email" screen instead of the link page.
    if (readRef.current) return;
    readRef.current = true;
    const token = takeVerificationToken(window.location, window.history);
    setLink(token ? { status: 'present', token } : { status: 'absent' });
  }, []);

  useEffect(() => {
    // The link opened in a tab that already shows /verify-email (pasted, or the mail client reused
    // the tab) changes only the fragment: no new document, so the read above does not run again.
    // A new token replaces the screen; it is still spent only by the button.
    const onHashChange = () => {
      const token = takeVerificationToken(window.location, window.history);
      if (token) setLink({ status: 'present', token });
    };
    window.addEventListener('hashchange', onHashChange);
    return () => {
      window.removeEventListener('hashchange', onHashChange);
    };
  }, []);

  if (link.status === 'reading') {
    return (
      <main className="flex min-h-svh items-center justify-center">
        <Spinner size="l" />
      </main>
    );
  }
  return link.status === 'present' ? (
    <VerifyLinkCard
      key={link.token}
      token={link.token}
      onRequestNew={() => {
        setLink({ status: 'absent' });
      }}
    />
  ) : (
    <ConfirmEmailCard />
  );
}
