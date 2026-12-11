import { notFound } from 'next/navigation';
import { legacyInviteLinksAccepted } from '@/shared/config';

/**
 * /invite/[token] — the link format before UL-477. The invite layout moves the token into storage
 * and replaces the address with /invite, so this page renders nothing while the old format is
 * still accepted, and is a plain 404 afterwards.
 */
export function LegacyInvitePage() {
  if (!legacyInviteLinksAccepted()) notFound();
  return null;
}
