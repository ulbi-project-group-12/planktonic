'use client';

import type { ReactNode } from 'react';
import { INVITE_START_COOKIE, INVITE_START_COOKIE_PATH } from '@app/contracts';
import { readPendingInvite } from '@/shared/config';

/** Long enough for the navigation it is set for. */
const MAX_AGE_SECONDS = 60;

/**
 * Hands the kept invitation to the GitHub start (UL-962): a new account may need it. The start is
 * a navigation, so it has no body, and the address would put the token in the proxy logs (UL-477).
 * Only that route gets the cookie, and it clears it. `Secure` is left out on http, where a browser
 * may drop the cookie: local development.
 */
function handInviteToStart(): void {
  const token = readPendingInvite();
  if (token === undefined) return;
  // A kept token is base64url (`readPendingInvite` checks it), so it needs no encoding.
  const secure = window.location.protocol === 'https:' ? '; Secure' : '';
  document.cookie = `${INVITE_START_COOKIE}=${token}; Path=${INVITE_START_COOKIE_PATH}; Max-Age=${String(MAX_AGE_SECONDS)}; SameSite=Strict${secure}`;
}

/**
 * The link to `routes.githubSignIn` of the sign-in and registration pages. A plain anchor, never
 * the router: the api's start route answers with a redirect chain to GitHub and back, and only a
 * full navigation can follow it. An invitation this browser keeps goes along at the moment of the
 * click, a middle click included: signing in creates the account when none matches.
 */
export function GithubStartLink({
  href,
  className,
  children,
}: {
  href: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <a href={href} className={className} onClick={handInviteToStart} onAuxClick={handInviteToStart}>
      {children}
    </a>
  );
}
