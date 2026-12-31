import { Logger } from '@nestjs/common';
import { expect, it, vi } from 'vitest';
import { ImpersonationService } from './impersonation.service.js';

const TX = { tx: true } as never;
const TARGET = '019a8f00-0000-7000-8000-000000000004';

it('ends every open sign-in into an account, and drops the sockets only when told (UL-565)', async () => {
  vi.spyOn(Logger.prototype, 'log').mockReturnValue(undefined);
  const repository = {
    listOpenIdsInto: vi.fn().mockResolvedValue(['first', 'gone', 'second']),
    // `gone` ended by itself between the list and its end.
    end: vi.fn((_tx: unknown, id: string) =>
      Promise.resolve(
        id === 'gone' ? null : { id, targetUserId: TARGET, sessionId: `session of ${id}` },
      ),
    ),
    findNotice: vi.fn().mockResolvedValue(null),
  };
  const audit = { record: vi.fn().mockResolvedValue({}) };
  const sockets = { disconnectSession: vi.fn() };
  const none = {} as never;
  const service = new ImpersonationService(
    repository as never,
    audit as never,
    none,
    none,
    sockets,
    none,
    none,
  );
  const actor = { kind: 'user', userId: 'admin' } as never;

  const announce = await service.endAllInto(TX, TARGET, actor, {});

  expect(repository.listOpenIdsInto).toHaveBeenCalledExactlyOnceWith(TX, TARGET);
  expect(repository.end.mock.calls).toEqual([
    [TX, 'first', 'STOPPED'],
    [TX, 'gone', 'STOPPED'],
    [TX, 'second', 'STOPPED'],
  ]);
  expect(audit.record).toHaveBeenCalledTimes(2);
  expect(sockets.disconnectSession).not.toHaveBeenCalled();

  announce();
  expect(sockets.disconnectSession.mock.calls).toEqual([
    ['session of first'],
    ['session of second'],
  ]);
});
