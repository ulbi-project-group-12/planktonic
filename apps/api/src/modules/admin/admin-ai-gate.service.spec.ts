import { HttpException, Logger } from '@nestjs/common';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ProviderGateUnavailableError } from '../ai/provider-gate.js';
import { AdminAiGateService } from './admin-ai-gate.service.js';
import type { LockedCaller } from './admin-user-actions.repository.js';

const TX = { name: 'transaction' };
const REASON = 'The provider sent a wrong Retry-After';
const caller = {
  userId: '01936b2e-0000-7000-8000-000000000003',
  sessionId: '01936b2e-0000-7000-8000-000000000002',
  request: { requestId: 'req-1', ip: null, userAgent: null },
  route: { method: 'POST', originalUrl: '/api/admin/ai/gate/release' },
};
const inMode: LockedCaller = {
  platformRole: 'PLATFORM_ADMIN',
  totpEnabledAt: new Date(),
  adminModeUntil: new Date(Date.now() + 60 * 60 * 1000),
};

let steps: string[];
beforeEach(() => {
  steps = [];
  for (const level of ['log', 'warn', 'error'] as const) {
    vi.spyOn(Logger.prototype, level).mockReset().mockReturnValue(undefined);
  }
});

/** `failingCommit`: which transaction, from 1, does not commit. */
function setup(admin: LockedCaller | null = inMode, failingCommit = 0) {
  let commits = 0;
  const step = <T>(name: string, value: T) =>
    vi.fn<(...args: unknown[]) => Promise<T>>(() => {
      steps.push(name);
      return Promise.resolve(value);
    });
  const mocks = {
    release: step('release', { pauseMs: 3_600_000, daySpent: true }),
    record: step('audit', { id: 'audit' }),
    wake: step('wake', 7),
  };
  const service = new AdminAiGateService(
    {
      transaction: async (work: (tx: unknown) => Promise<unknown>) => {
        const value = await work(TX);
        commits += 1;
        if (commits === failingCommit) throw new Error('commit failed');
        steps.push('commit');
        return value;
      },
      lockCaller: step('lock admin', admin),
    } as never,
    { release: mocks.release } as never,
    { wake: mocks.wake } as never,
    { record: mocks.record } as never,
  );
  const run = () => service.release({ key: 'embed:shared', reason: REASON }, caller);
  return { ...mocks, run };
}

async function refusal(promise: Promise<unknown>) {
  const error: unknown = await promise.catch((caught: unknown) => caught);
  if (!(error instanceof HttpException)) throw new Error('Expected a refusal');
  return [error.getStatus(), (error.getResponse() as { code?: string }).code];
}

describe('AdminAiGateService.release', () => {
  const entry = {
    actor: { kind: 'user', userId: caller.userId, sessionId: caller.sessionId },
    target: { type: 'ai_gate', id: 'embed:shared' },
    reason: REASON,
    request: caller.request,
  };
  const actions = (record: ReturnType<typeof setup>['record']) =>
    record.mock.calls.map(([, entry]) => (entry as { action: string }).action);

  it('stores who asked, then ends the pause, then stores what was ended', async () => {
    const { run, record, release, wake } = setup();

    await expect(run()).resolves.toEqual({
      ...{ key: 'embed:shared', pauseMs: 3_600_000, daySpent: true, woken: 7 },
    });

    expect(steps).toEqual(['lock admin', 'audit', 'commit', 'release', 'audit', 'commit', 'wake']);
    expect(record.mock.calls).toEqual([
      [TX, { ...entry, action: 'admin.ai_gate.release_requested' }],
      [
        TX,
        {
          ...entry,
          action: 'admin.ai_gate.release',
          before: { pauseMs: 3_600_000, daySpent: true },
          after: { pauseMs: 0, daySpent: false },
          meta: { requestAuditId: 'audit' },
        },
      ],
    ]);
    expect(release).toHaveBeenCalledExactlyOnceWith('embed:shared');
    expect(wake).toHaveBeenCalledExactlyOnceWith('embed:shared');
  });

  it.each([
    ['the session ended', null, [401, 'auth.unauthorized']],
    ['the role was taken away', { ...inMode, platformRole: null }, [404, undefined]],
    [
      'Admin Mode ended',
      { ...inMode, adminModeUntil: new Date(0) },
      [403, 'platform.admin_mode_required'],
    ],
  ])('touches nothing when %s while it waited', async (_name, admin, answer) => {
    const { run } = setup(admin);
    const [status, code] = await refusal(run());

    expect(status).toBe(answer[0]);
    if (answer[1] !== undefined) expect(code).toBe(answer[1]);
    expect(steps).toEqual(['lock admin']);
  });

  it('releases nothing without the audit record', async () => {
    const { run, record, release, wake } = setup();
    record.mockRejectedValue(new Error('database is away'));

    await expect(run()).rejects.toThrow('database is away');
    expect(release).not.toHaveBeenCalled();
    expect(wake).not.toHaveBeenCalled();
  });

  it('releases nothing when the commit of the request fails', async () => {
    const t = setup(inMode, 1);
    await expect(t.run()).rejects.toThrow('commit failed');
    expect(t.release).not.toHaveBeenCalled();
  });

  it('answers 503 without Redis, and says in the journal that it was not confirmed', async () => {
    const t = setup();
    t.release.mockRejectedValue(new ProviderGateUnavailableError());

    expect(await refusal(t.run())).toEqual([503, 'service.unavailable']);
    expect(actions(t.record)).toEqual([
      'admin.ai_gate.release_requested',
      'admin.ai_gate.release_failed',
    ]);
    expect(t.record).toHaveBeenLastCalledWith(
      TX,
      expect.objectContaining({ meta: { requestAuditId: 'audit' } }),
    );
    expect(t.wake).not.toHaveBeenCalled();
  });

  it('wakes the jobs also when the outcome cannot be stored', async () => {
    const t = setup(inMode, 2);
    await expect(t.run()).resolves.toMatchObject({ pauseMs: 3_600_000, woken: 7 });
    expect(actions(t.record)[0]).toBe('admin.ai_gate.release_requested');
  });

  it('answers 503 when Redis fails only while the jobs wake, and a repeat ends it', async () => {
    const t = setup();
    t.wake.mockRejectedValueOnce(new Error('Connection is closed.'));

    expect(await refusal(t.run())).toEqual([503, 'service.unavailable']);
    expect(steps).toContain('commit');
    await expect(t.run()).resolves.toMatchObject({ woken: 7 });
  });
});
