import { describe, expect, it } from 'vitest';
import { groupAuditEntries, isRestorable, type AuditEntry } from './audit-groups';

const entry = (id: string, part: Partial<AuditEntry> = {}): AuditEntry => ({
  id,
  createdAt: '2026-03-01T10:00:00Z',
  actorKind: 'USER',
  actorUserId: null,
  subjectUserId: null,
  impersonationId: null,
  sessionId: null,
  action: 'settings.update',
  targetType: null,
  targetId: null,
  before: null,
  after: null,
  reason: null,
  requestId: null,
  ip: null,
  userAgent: null,
  meta: null,
  ...part,
});

describe('groupAuditEntries', () => {
  it('passes plain records through', () => {
    const rows = groupAuditEntries([entry('a'), entry('b')]);
    expect(rows.map((r) => r.kind)).toEqual(['entry', 'entry']);
  });

  it('groups a contiguous run of one impersonation id', () => {
    const rows = groupAuditEntries([
      entry('c', { impersonationId: 's1' }),
      entry('b', { impersonationId: 's1' }),
      entry('a', { impersonationId: 's1' }),
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: 'session', impersonationId: 's1' });
    expect((rows[0] as { entries: AuditEntry[] }).entries.map((e) => e.id)).toEqual([
      'c',
      'b',
      'a',
    ]);
  });

  it('does not merge rows of different sessions or interleaved plain rows', () => {
    const rows = groupAuditEntries([
      entry('d', { impersonationId: 's1' }),
      entry('c', { impersonationId: 's2' }),
      entry('b'),
      entry('a', { impersonationId: 's1' }),
    ]);
    expect(rows.map((r) => r.kind)).toEqual(['session', 'session', 'entry', 'session']);
    expect((rows[3] as { entries: AuditEntry[] }).entries).toHaveLength(1);
  });
});

describe('isRestorable', () => {
  it.each([
    [entry('a', { targetType: 'setting', before: { overridden: true, value: 1 } }), true],
    [entry('a', { targetType: 'setting', before: { overridden: false } }), true],
    [
      entry('a', {
        action: 'settings.restore',
        targetType: 'setting',
        before: { overridden: true },
      }),
      true,
    ],
    [entry('a', { targetType: 'setting', before: null }), false],
    [entry('a', { targetType: 'setting', before: { value: 1 } }), false],
    [
      entry('a', {
        action: 'admin_mode.enter',
        targetType: 'session',
        before: { overridden: true },
      }),
      false,
    ],
    [
      entry('a', { action: 'settings.update', targetType: 'user', before: { overridden: true } }),
      false,
    ],
  ])('row %# → %s', (row, expected) => {
    expect(isRestorable(row)).toBe(expected);
  });
});
