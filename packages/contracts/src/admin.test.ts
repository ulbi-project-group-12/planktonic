import { describe, expect, it } from 'vitest';
import {
  AUDIT_LOG_DEFAULT_PAGE_SIZE,
  AdminModeEnterRequestSchema,
  AuditLogQuerySchema,
} from './admin.js';

describe('AdminModeEnterRequestSchema', () => {
  it('takes an authenticator code or a recovery code, like the sign-in second step', () => {
    expect(AdminModeEnterRequestSchema.parse({ code: ' 123456 ' })).toEqual({ code: '123456' });
    expect(AdminModeEnterRequestSchema.parse({ code: 'ABCD-EFGH' }).code).toBe('ABCD-EFGH');
    expect(AdminModeEnterRequestSchema.safeParse({ code: '12345' }).success).toBe(false);
    expect(AdminModeEnterRequestSchema.safeParse({}).success).toBe(false);
  });
});

describe('AuditLogQuerySchema', () => {
  it('defaults the page size and drops unknown keys', () => {
    expect(AuditLogQuerySchema.parse({ utm: 'x' })).toEqual({ limit: AUDIT_LOG_DEFAULT_PAGE_SIZE });
  });

  it('accepts every filter', () => {
    const query = AuditLogQuerySchema.parse({
      actor: '0193b6f0-0000-7000-8000-000000000001',
      actorKind: 'CLI',
      action: 'admin_mode.*',
      from: '2026-12-01T00:00:00Z',
      to: '2026-12-10T00:00:00+03:00',
      before: '0193b6f0-0000-7000-8000-000000000002',
      limit: '20',
    });
    expect(query.limit).toBe(20);
    expect(query.action).toBe('admin_mode.*');
  });

  it.each([
    { limit: '0' },
    { limit: '101' },
    { limit: '1e2' },
    { actor: 'not-a-uuid' },
    { actorKind: 'ROBOT' },
    { action: 'Admin Mode' },
    { action: 'admin_mode.*.enter' },
    { from: '2026-12-01' },
    { from: '2026-12-10T00:00:00Z', to: '2026-12-01T00:00:00Z' },
    { from: '2026-12-10T00:00:00Z', to: '2026-12-10T00:00:00Z' },
  ])('rejects %o', (input) => {
    expect(AuditLogQuerySchema.safeParse(input).success).toBe(false);
  });
});
