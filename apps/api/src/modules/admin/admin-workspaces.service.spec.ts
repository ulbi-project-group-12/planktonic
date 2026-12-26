import type { ConfigService } from '@nestjs/config';
import { describe, expect, it, vi } from 'vitest';
import type { AuditService } from '../../core/audit/audit.service.js';
import type { Env } from '../../core/config/env.js';
import { decodeCursor, encodeCursor } from './admin-workspaces.cursor.js';
import type { AdminWorkspacesRepository } from './admin-workspaces.repository.js';
import { AdminWorkspacesService } from './admin-workspaces.service.js';

const IDS = ['01936b2e-0000-7000-8000-000000000001', '01936b2e-0000-7000-8000-000000000002'];
const OWNER_ID = '01936b2e-0000-7000-8000-000000000009';
const caller = {
  userId: '01936b2e-0000-7000-8000-000000000003',
  sessionId: '01936b2e-0000-7000-8000-000000000004',
  request: { requestId: 'req-1', ip: null, userAgent: null },
};
const actor = { kind: 'user', userId: caller.userId, sessionId: caller.sessionId };
const TX = { name: 'transaction' };
const SECRET = 'unit-test-secret-of-at-least-32-characters';

const rows = IDS.map((id) => ({
  id,
  name: 'Acme',
  slug: 'acme',
  createdAt: new Date(0),
  memberCount: 1,
  projectCount: 0,
  fileBytes: '9007199254740993',
  sortName: 'acme',
}));

function setup({ found = rows, card = true } = {}) {
  const record = vi.fn().mockResolvedValue({ id: 'audit' });
  const owners = [{ id: OWNER_ID, name: 'Ada', email: 'ada@example.com', deactivatedAt: null }];
  const repository = {
    transaction: (work: (tx: unknown) => unknown) => Promise.resolve(work(TX)),
    list: vi.fn().mockResolvedValue(found),
    card: vi.fn().mockResolvedValue(card ? { ...rows[0], owners } : null),
  };
  const service = new AdminWorkspacesService(
    repository as unknown as AdminWorkspacesRepository,
    { record } as unknown as AuditService,
    { getOrThrow: () => SECRET } as unknown as ConfigService<Env>,
  );
  return { service, record, list: repository.list };
}

describe('AdminWorkspacesService', () => {
  it('cuts the page, names the next one and journals only the ids shown', async () => {
    const { service, record } = setup();

    const page = await service.list({ q: 'secret plan', sort: 'name', limit: 1 }, caller);

    expect(page.items.map((item) => item.id)).toEqual([IDS[0]]);
    expect(page.items[0]!.fileBytes).toBe('9007199254740993');
    expect(decodeCursor(page.nextCursor!, 'name', SECRET)).toEqual({
      sort: 'name',
      value: 'acme',
      id: IDS[0],
    });
    expect(record).toHaveBeenCalledExactlyOnceWith(TX, {
      actor,
      action: 'admin.workspace.list',
      request: caller.request,
      meta: {
        workspaceIds: [IDS[0]],
        searched: true,
        filters: { createdFrom: undefined, createdTo: undefined },
        sort: 'name',
        cursor: undefined,
        limit: 1,
      },
    });
    expect(JSON.stringify(record.mock.calls)).not.toContain('secret plan');
  });

  it('journals an empty last page too', async () => {
    const { service, record } = setup({ found: [] });

    await expect(service.list({ sort: 'newest', limit: 50 }, caller)).resolves.toEqual({
      items: [],
      nextCursor: null,
    });
    expect(record).toHaveBeenCalledOnce();
  });

  it('reads on from the values in the cursor and journals its id alone', async () => {
    const { service, record, list } = setup({ found: [] });
    const from = { sort: 'name' as const, value: 'secret name', id: IDS[1]! };
    const query = { sort: 'name' as const, cursor: encodeCursor(from, SECRET), limit: 50 };

    await service.list(query, caller);

    expect(list).toHaveBeenCalledExactlyOnceWith(TX, query, from);
    expect(record.mock.calls[0]![1]).toMatchObject({ meta: { cursor: IDS[1] } });
    expect(JSON.stringify(record.mock.calls)).not.toContain(query.cursor);
  });

  it('refuses a cursor of another sort, without a read or a record', async () => {
    const { service, record, list } = setup();
    const cursor = encodeCursor({ sort: 'newest', id: IDS[0]! }, SECRET);

    await expect(service.list({ sort: 'name', cursor, limit: 50 }, caller)).rejects.toMatchObject({
      status: 400,
    });
    expect(list).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
  });

  it('journals a card read with its owners, and nothing for an unknown id', async () => {
    const { service, record } = setup();

    await service.card(IDS[0]!, caller);

    expect(record).toHaveBeenCalledExactlyOnceWith(TX, {
      actor,
      action: 'admin.workspace.view',
      target: { type: 'workspace', id: IDS[0] },
      request: caller.request,
      meta: { ownerIds: [OWNER_ID] },
    });

    const unknown = setup({ card: false });
    await expect(unknown.service.card(IDS[0]!, caller)).rejects.toMatchObject({ status: 404 });
    expect(unknown.record).not.toHaveBeenCalled();
  });

  it('shows nothing when the record cannot be written', async () => {
    const { service, record } = setup();
    record.mockRejectedValue(new Error('audit write failed'));

    await expect(service.list({ sort: 'newest', limit: 50 }, caller)).rejects.toThrow('audit');
    await expect(service.card(IDS[0]!, caller)).rejects.toThrow('audit');
  });
});
