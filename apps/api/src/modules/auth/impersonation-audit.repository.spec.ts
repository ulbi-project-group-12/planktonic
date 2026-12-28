import { describe, expect, it, vi } from 'vitest';
import { ActorContext } from '../../core/access/actor-context.js';
import type { AuditService } from '../../core/audit/audit.service.js';
import type { PrismaService } from '../../core/prisma/prisma.service.js';
import type { AuthRequest } from './auth.request.js';
import { ImpersonationAuditor } from './impersonation-audit.repository.js';

const SUPPORT = { id: 'impersonation-1', adminUserId: 'admin-1', parentSessionId: 'session-1' };
const REQUEST = {
  headers: { 'user-agent': 'browser' },
  method: 'GET',
  originalUrl: '/api/workspaces/acme/search/messages?q=secret',
  route: { path: '/api/workspaces/:slug/search/messages' },
  params: { slug: 'acme' },
  user: { id: 'user-1' },
  sessionId: 'session-3',
} as unknown as AuthRequest;

function setup() {
  const record = vi.fn<AuditService['record']>().mockResolvedValue(undefined as never);
  const prisma = {
    $transaction: (work: (tx: unknown) => Promise<unknown>) => work({}),
  } as unknown as PrismaService;
  return {
    auditor: new ImpersonationAuditor(prisma, { record } as unknown as AuditService),
    record,
  };
}

describe('ImpersonationAuditor.refused (ADR-0007 §7.10)', () => {
  it('names the administrator, the person, the session and the route, never the query', async () => {
    const { auditor, record } = setup();
    await ActorContext.run(() => auditor.refused(REQUEST, 'request.rate_limited'), SUPPORT);
    expect(record).toHaveBeenCalledOnce();
    expect(record.mock.calls[0]![1]).toMatchObject({
      actor: { userId: 'admin-1', sessionId: 'session-1' },
      action: 'impersonation.refused',
      subjectUserId: 'user-1',
      impersonationId: 'impersonation-1',
      meta: {
        method: 'GET',
        route: '/api/workspaces/:slug/search/messages',
        resourceIds: { slug: 'acme' },
        impersonationSessionId: 'session-3',
        refusal: 'request.rate_limited',
      },
    });
    expect(JSON.stringify(record.mock.calls)).not.toContain('secret');
  });

  it('writes nothing for a request that is nobody’s support session', async () => {
    const { auditor, record } = setup();
    await ActorContext.run(() => auditor.refused(REQUEST, 'request.rate_limited'));
    expect(record).not.toHaveBeenCalled();
  });
});
