import { describe, expect, it, vi } from 'vitest';
import { Prisma } from '../../generated/prisma/client.js';
import { markOwnMessageRead, unreadCountExcludingOwn } from './read-state.repository.js';

const USER = '00000000-0000-7000-8000-000000000002';
const CHANNEL = '00000000-0000-7000-8000-000000000001';

const oneLine = (sql: string) => sql.replaceAll(/\s+/g, ' ');

describe('unreadCountExcludingOwn (UL-787)', () => {
  it("subtracts only the caller's own rows above the read pointer, never below zero", () => {
    const fragment = unreadCountExcludingOwn(
      USER,
      Prisma.raw('c.id'),
      Prisma.raw('c.last_seq'),
      Prisma.raw('COALESCE(rs.last_read_seq, 0)'),
    );
    const sql = oneLine(fragment.sql);

    expect(sql).toContain('GREATEST(c.last_seq - COALESCE(rs.last_read_seq, 0) -');
    expect(sql).toContain('SELECT count(*) FROM messages om');
    expect(sql).toContain('om.channel_id = c.id');
    expect(sql).toContain('om.author_id = ?::uuid');
    expect(sql).toContain('om.seq > COALESCE(rs.last_read_seq, 0)');
    // A soft-deleted foreign message keeps its seq position in the span, as before UL-787.
    expect(sql).not.toContain('deleted_at');
    expect(fragment.values).toEqual([USER]);
  });
});

describe('markOwnMessageRead (UL-787)', () => {
  it('builds a monotonic upsert gated on the open interval having no foreign message', async () => {
    const executeRaw = vi.fn().mockResolvedValue(1);
    const tx = { $executeRaw: executeRaw } as unknown as Prisma.TransactionClient;

    await markOwnMessageRead(tx, USER, CHANNEL, 7n);

    expect(executeRaw).toHaveBeenCalledOnce();
    const query = executeRaw.mock.calls[0]?.[0] as Prisma.Sql;
    const sql = oneLine(query.sql);
    expect(sql).toContain('WHEN state.last_read_seq IS NULL THEN proposed.seq');
    expect(sql).toContain('WHEN NOT EXISTS');
    expect(sql).toContain('fm.author_id <> proposed.user_id');
    expect(sql).toContain('fm.seq > state.last_read_seq');
    expect(sql).toContain('fm.seq < proposed.seq');
    expect(sql).toContain('last_read_seq = GREATEST(rs.last_read_seq, EXCLUDED.last_read_seq)');
    expect(query.values).toEqual([USER, CHANNEL, 7n]);
  });
});
