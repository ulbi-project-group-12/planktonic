'use client';

import { usePathname, useRouter } from 'next/navigation';
import { type ReactNode, useEffect, useLayoutEffect } from 'react';
import { captureInviteToken, legacyInviteLinksAccepted, routes } from '@/shared/config';
import { Spinner } from '@/shared/ui';
import { SessionGate } from '../app-layout';

/**
 * The invite link is opened from outside the app, usually in a fresh tab with no access token in
 * memory. Only a signed-in user may accept an invite (ADR-0002 §2), so the page sits behind the
 * same gate as the app: it restores the session silently, and a guest goes to the login screen
 * and comes back to the link afterwards. No shell: the visitor is not a member yet.
 *
 * The token must never reach a server in a path or query (UL-477): the link carries it in the
 * fragment, and `keepAddressFragment` moves it into local storage before the router starts. This
 * layout does the same for a link opened later in the tab, before the gate can copy the current
 * address into the login screen's `next`: a layout effect runs before every passive effect of the
 * gate below it, so the gate only ever sees the bare `/invite`. The old `/invite/<token>` format
 * is stored the same way and replaced by `/invite` before the gate renders at all.
 */
export function InviteLayout({ children }: Readonly<{ children: ReactNode }>) {
  const pathname = usePathname();
  const router = useRouter();
  // Only `/invite/<token>` is the old format. The channel invitation page (`/channel-invite/…`)
  // shares this layout and goes straight to the gate: its id is useless without being the
  // addressee, and nothing here may redirect it.
  const legacy = /^\/invite\/[^/]+\/?$/.test(pathname);
  const legacyAccepted = legacy && legacyInviteLinksAccepted();

  useLayoutEffect(() => {
    const { fragment } = captureInviteToken(window.location, window.history);
    // The router hydrated with the fragment in its own copy of the address and would write it
    // back on its next update (a refresh, say): tell it the address is the bare page now.
    if (fragment) router.replace(routes.invite(), { scroll: false });
  }, [pathname, router]);

  // A second link pasted into this tab is a same-document fragment change: no reload, no new
  // pathname. It is captured the same way, and the page re-reads storage on PENDING_INVITE_EVENT.
  useEffect(() => {
    function onHashChange() {
      const { fragment } = captureInviteToken(window.location, window.history);
      if (fragment) router.replace(routes.invite(), { scroll: false });
    }
    window.addEventListener('hashchange', onHashChange);
    return () => {
      window.removeEventListener('hashchange', onHashChange);
    };
  }, [router]);

  useEffect(() => {
    if (legacyAccepted) router.replace(routes.invite());
  }, [legacyAccepted, router]);

  // A retired old-format link: the page answers 404 without the gate's detour through login.
  if (legacy && !legacyAccepted) return children;
  if (legacy) {
    return (
      <main className="flex min-h-svh items-center justify-center">
        <Spinner size="l" />
      </main>
    );
  }
  return <SessionGate>{children}</SessionGate>;
}
