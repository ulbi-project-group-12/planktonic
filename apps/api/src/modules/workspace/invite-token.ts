import { createHash } from 'node:crypto';

/** The form an invitation token is stored in: the clear one exists only in the link. */
export function hashInviteToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}
