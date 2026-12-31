import { HttpException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import type { PrismaService } from '../../core/prisma/prisma.service.js';
import type { VoiceRevocationRepository } from './voice-revocation.repository.js';
import { VoiceRepository } from './voice.repository.js';

const CALLER = {
  userId: '0193a4f2-0000-7000-8000-0000000000aa',
  sessionId: '0193a4f2-0000-7000-8000-0000000000cc',
};

function setup(live: boolean, holder: string | null = CALLER.sessionId) {
  const order: string[] = [];
  const step = (name: string, result: unknown) =>
    vi.fn(() => {
      order.push(name);
      return Promise.resolve(result);
    });
  const tx = { $queryRaw: step('session', live ? [{ live: 1 }] : []) };
  const states = {
    lockAccessFactsForSigning: step('memberships and user', { channel: { id: 'channel' } }),
    lockStateForSigning: step('state', { generation: 2n, sessionId: holder }),
    assignSession: step('assign', 3n),
  };
  const repository = new VoiceRepository(
    {
      $transaction: (run: (client: typeof tx) => Promise<unknown>) => run(tx),
    } as unknown as PrismaService,
    states as unknown as VoiceRevocationRepository,
  );
  const sign = step('sign', 'token');
  const check = () => void order.push('check');
  const endReplaced = vi.fn<Parameters<VoiceRepository['withTokenAccess']>[4]>(() => {
    order.push('end replaced');
    return Promise.resolve();
  });
  const run = (caller = CALLER) =>
    repository.withTokenAccess('team', 'channel', caller, check, endReplaced, sign);
  return { run, order, tx, states, endReplaced, sign };
}

it('signs for a live session, read after the user is locked (UL-565)', async () => {
  const { run, order, tx } = setup(true);

  await expect(run()).resolves.toBe('token');

  expect(order).toEqual(['memberships and user', 'check', 'session', 'state', 'sign']);
  const [sql, ...values] = tx.$queryRaw.mock.calls[0] as unknown as [string[], ...unknown[]];
  expect(sql.join('?')).toMatch(/WHERE id = \?::uuid AND user_id = \?::uuid/);
  expect(sql.join('?')).toMatch(/revoked_at IS NULL AND expires_at > clock_timestamp\(\)/);
  expect(values).toEqual([CALLER.sessionId, CALLER.userId]);
});

it('answers 401 and signs nothing for a session that has ended', async () => {
  const { run, order } = setup(false);

  const refusal: unknown = await run().catch((error: unknown) => error);

  expect(refusal).toBeInstanceOf(HttpException);
  expect((refusal as HttpException).getStatus()).toBe(401);
  expect(order).toEqual(['memberships and user', 'check', 'session']);
});

describe('a generation belongs to one session (UL-1098)', () => {
  const before = ['memberships and user', 'check', 'session', 'state'];

  it('keeps the generation of the session that asks again, whatever the case of its id', async () => {
    const { run, order, sign } = setup(true);
    await run({ ...CALLER, sessionId: CALLER.sessionId.toUpperCase() });
    expect(order).toEqual([...before, 'sign']);
    expect(sign).toHaveBeenCalledExactlyOnceWith({ channel: { id: 'channel' } }, 2n);
  });

  it('ends the call of another session before the state goes to this one', async () => {
    const { run, order, tx, states, endReplaced, sign } = setup(true, 'other');
    await run();
    expect(order).toEqual([...before, 'end replaced', 'assign', 'sign']);
    expect(endReplaced).toHaveBeenCalledExactlyOnceWith(tx, 'channel');
    expect(states.assignSession).toHaveBeenCalledExactlyOnceWith(
      tx,
      'channel',
      CALLER.userId,
      CALLER.sessionId,
    );
    expect(sign).toHaveBeenCalledExactlyOnceWith({ channel: { id: 'channel' } }, 3n);
  });

  it('ends nothing when no session is known to hold the state', async () => {
    const { run, order } = setup(true, null);
    await run();
    expect(order).toEqual([...before, 'assign', 'sign']);
  });
});
