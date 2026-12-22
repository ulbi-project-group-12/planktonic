import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import { PlatformRole } from '../../../src/generated/prisma/client.js';
import { authorization, openAdminMode } from './http.js';
import type { Stand } from './stand.js';

/**
 * The `Authorization` header of an impersonation session as `userId` (ADR-0007): a platform admin
 * with 2FA, in Admin Mode, starts it with a reason and a ticket, and the handoff is exchanged for
 * the session's token.
 */
export async function impersonate(stand: Stand, userId: string): Promise<string> {
  const app = stand.apps[0]!;
  const base = `${await app.getUrl()}/api`;
  const support = await stand.prisma.user.create({
    data: {
      name: `support-${randomUUID()}`,
      email: `support-${randomUUID()}@users.invalid`,
      passwordHash: '!',
      emailVerifiedAt: new Date(),
      totpEnabledAt: new Date(),
      platformRole: PlatformRole.PLATFORM_ADMIN,
    },
  });
  const header = await authorization(app, support.id);
  await openAdminMode(stand.prisma, header);
  const started = await fetch(`${base}/admin/impersonations`, {
    method: 'POST',
    headers: { authorization: header, 'content-type': 'application/json' },
    body: JSON.stringify({ userId, reason: 'access check', ticketRef: 'SUP-369' }),
  });
  expect(started.status).toBe(201);
  const { handoff } = (await started.json()) as { handoff: string };
  const exchanged = await fetch(`${base}/auth/impersonation/exchange`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ handoff }),
  });
  expect(exchanged.status).toBe(200);
  const { accessToken } = (await exchanged.json()) as { accessToken: string };
  return `Bearer ${accessToken}`;
}
