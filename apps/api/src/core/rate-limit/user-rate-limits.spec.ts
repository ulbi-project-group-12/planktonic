import type { ExecutionContext } from '@nestjs/common';
import { HttpException, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { RateLimitedAck, RateLimitedResponse } from '@app/contracts';
import { describe, expect, it, vi } from 'vitest';
import { ActorContext } from '../access/actor-context.js';
import type { ImpersonationRefusals } from '../access/impersonation-refusals.js';
import { RateLimit, RateLimitGuard } from './rate-limit.guard.js';
import { RATE_LIMIT_POLICIES } from './rate-limit.policies.js';
import type { RateLimitBucket, RateLimitDecision } from './rate-limit.store.js';
import type { RateLimiter } from './rate-limiter.js';
import { socketRateLimit } from './socket-rate-limit.js';
import { rateLimitedBody, UserRateLimits } from './user-rate-limits.js';

const USER = '00000000-0000-7000-8000-000000000001';

function limitsAnswering(decision: RateLimitDecision | Error) {
  const consume = vi.fn<(buckets: readonly RateLimitBucket[]) => Promise<RateLimitDecision>>(() =>
    decision instanceof Error ? Promise.reject(decision) : Promise.resolve(decision),
  );
  const limits = new UserRateLimits({ consume } as unknown as RateLimiter, RATE_LIMIT_POLICIES);
  return { limits, consume };
}

describe('UserRateLimits', () => {
  it('counts every window of a policy as its own bucket keyed by the user', async () => {
    const { limits, consume } = limitsAnswering({ allowed: true });
    await limits.consume('message.send', USER);
    expect(consume).toHaveBeenCalledWith([
      { scope: 'user:message.send:5000', subject: USER, limit: 5, windowMs: 5_000 },
      { scope: 'user:message.send:60000', subject: USER, limit: 60, windowMs: 60_000 },
    ]);
  });

  it('limits sending to 5 per 5 s and 60 per minute, typing to 1 per 2 s', () => {
    expect(RATE_LIMIT_POLICIES['message.send']).toEqual([
      { limit: 5, windowMs: 5_000 },
      { limit: 60, windowMs: 60_000 },
    ]);
    expect(RATE_LIMIT_POLICIES.typing).toEqual([{ limit: 1, windowMs: 2_000 }]);
  });

  it('limits edits to 30 per minute and 300 per hour (UL-388)', () => {
    expect(RATE_LIMIT_POLICIES['message.edit']).toEqual([
      { limit: 30, windowMs: 60_000 },
      { limit: 300, windowMs: 3_600_000 },
    ]);
  });

  it.each([
    ['message.change', [20, 5_000], [120, 60_000]],
    ['conversation.open', [30, 60_000], [300, 3_600_000]],
    ['invite', [60, 60_000], [300, 3_600_000]],
    ['create', [20, 600_000], [60, 86_400_000]],
    ['workspace.create', [3, 3_600_000], [10, 86_400_000]],
    ['schedule', [30, 60_000]],
    ['push.test', [5, 60_000], [20, 3_600_000]],
  ] as const)('limits %s to the numbers of UL-920', (policy, ...windows) => {
    expect(RATE_LIMIT_POLICIES[policy]).toEqual(
      windows.map(([limit, windowMs]) => ({ limit, windowMs })),
    );
  });

  it('limits upload links to 60 per minute and 300 per hour', () => {
    expect(RATE_LIMIT_POLICIES.upload).toEqual([
      { limit: 60, windowMs: 60_000 },
      { limit: 300, windowMs: 3_600_000 },
    ]);
  });

  it('enforce throws the contract 429 with retryAfterMs', async () => {
    const { limits } = limitsAnswering({ allowed: false, retryAfterMs: 1_234 });
    const error = await limits.enforce('message.send', USER).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HttpException);
    expect((error as HttpException).getStatus()).toBe(429);
    expect(RateLimitedResponse.parse((error as HttpException).getResponse())).toMatchObject({
      code: 'request.rate_limited',
      retryAfterMs: 1_234,
    });
  });

  it('builds a body the contract accepts, with a whole positive wait', () => {
    expect(RateLimitedResponse.parse(rateLimitedBody(0.4))).toEqual({
      statusCode: 429,
      code: 'request.rate_limited',
      message: 'Too many requests, retry later',
      error: 'Too Many Requests',
      retryAfterMs: 1,
    });
  });
});

class Handlers {
  @RateLimit('message.send')
  limited(): void {}

  open(): void {}
}

function httpContext(handler: () => void, user: { id: string } | undefined) {
  const context = {
    getHandler: () => handler,
    switchToHttp: () => ({ getRequest: () => ({ user }) }),
  } as unknown as ExecutionContext;
  return { context };
}

describe('RateLimitGuard', () => {
  it('lets a request under the limit through and counts it for the caller', async () => {
    const { limits, consume } = limitsAnswering({ allowed: true });
    const { context } = httpContext(Handlers.prototype.limited, { id: USER });
    await expect(new RateLimitGuard(new Reflector(), limits).canActivate(context)).resolves.toBe(
      true,
    );
    expect(consume).toHaveBeenCalledOnce();
  });

  it('answers 429 with retryAfterMs over the limit', async () => {
    const { limits } = limitsAnswering({ allowed: false, retryAfterMs: 4_001 });
    const { context } = httpContext(Handlers.prototype.limited, { id: USER });
    const error = await new RateLimitGuard(new Reflector(), limits)
      .canActivate(context)
      .catch((e: unknown) => e);
    expect((error as HttpException).getStatus()).toBe(429);
    expect((error as HttpException).getResponse()).toMatchObject({ retryAfterMs: 4_001 });
  });

  it('does not count a route without a policy', async () => {
    const { limits, consume } = limitsAnswering({ allowed: true });
    const { context } = httpContext(Handlers.prototype.open, { id: USER });
    await expect(new RateLimitGuard(new Reflector(), limits).canActivate(context)).resolves.toBe(
      true,
    );
    expect(consume).not.toHaveBeenCalled();
  });

  it('refuses an anonymous request instead of counting nobody', async () => {
    const { limits } = limitsAnswering({ allowed: true });
    const { context } = httpContext(Handlers.prototype.limited, undefined);
    await expect(
      new RateLimitGuard(new Reflector(), limits).canActivate(context),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('passes a Redis failure on as it is (503), not as a refusal', async () => {
    const unavailable = new HttpException('unavailable', 503);
    const { limits } = limitsAnswering(unavailable);
    const { context } = httpContext(Handlers.prototype.limited, { id: USER });
    await expect(new RateLimitGuard(new Reflector(), limits).canActivate(context)).rejects.toBe(
      unavailable,
    );
  });
});

describe('RateLimitGuard for a support session (ADR-0007 §7)', () => {
  const SUPPORT = { id: 'impersonation-1', adminUserId: 'admin-1', parentSessionId: 'session-1' };

  function guarded(decision: RateLimitDecision | Error) {
    const { limits, consume } = limitsAnswering(decision);
    const refused = vi.fn<ImpersonationRefusals['refused']>().mockResolvedValue();
    return {
      guard: new RateLimitGuard(new Reflector(), limits, { refused }),
      context: httpContext(Handlers.prototype.limited, { id: USER }).context,
      consume,
      refused,
    };
  }
  const subjects = (consume: ReturnType<typeof guarded>['consume']) =>
    consume.mock.calls.flatMap(([buckets]) => buckets.map(({ subject }) => subject));

  it('counts the administrator, not the person they signed in as', async () => {
    const { guard, context, consume, refused } = guarded({ allowed: true });
    await ActorContext.run(() => guard.canActivate(context), SUPPORT);
    // A second sign-in, from another session of the same administrator, is no fresh limit.
    await ActorContext.run(() => guard.canActivate(context), {
      ...SUPPORT,
      id: 'impersonation-2',
      parentSessionId: 'session-2',
    });
    expect(new Set(subjects(consume))).toEqual(new Set(['admin-1']));
    expect(refused).not.toHaveBeenCalled();
  });

  it('journals a refusal once, before the 429', async () => {
    const { guard, context, refused } = guarded({ allowed: false, retryAfterMs: 1_000 });
    await expect(ActorContext.run(() => guard.canActivate(context), SUPPORT)).rejects.toMatchObject(
      { status: 429 },
    );
    expect(refused).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ user: { id: USER } }),
      'request.rate_limited',
    );
  });

  it('does not answer 429 when the refusal cannot be journaled', async () => {
    const { guard, context, refused } = guarded({ allowed: false, retryAfterMs: 1_000 });
    const lost = new Error('journal');
    refused.mockRejectedValue(lost);
    await expect(ActorContext.run(() => guard.canActivate(context), SUPPORT)).rejects.toBe(lost);
  });

  it('serves nobody without a journal', async () => {
    const { limits, consume } = limitsAnswering({ allowed: true });
    const { context } = httpContext(Handlers.prototype.limited, { id: USER });
    await expect(
      ActorContext.run(
        () => new RateLimitGuard(new Reflector(), limits).canActivate(context),
        SUPPORT,
      ),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(consume).not.toHaveBeenCalled();
  });

  it('counts and journals nothing of the kind for the person themselves', async () => {
    const { guard, context, consume, refused } = guarded({ allowed: false, retryAfterMs: 1_000 });
    await expect(ActorContext.run(() => guard.canActivate(context))).rejects.toMatchObject({
      status: 429,
    });
    expect(new Set(subjects(consume))).toEqual(new Set([USER]));
    expect(refused).not.toHaveBeenCalled();
  });
});

/** Runs the middleware once; resolves with whether it called next, and what the ack got. */
async function deliver(
  decision: RateLimitDecision | Error,
  packet: unknown[],
): Promise<{ passed: boolean; consume: ReturnType<typeof vi.fn> }> {
  const consume = vi.fn(() =>
    decision instanceof Error ? Promise.reject(decision) : Promise.resolve(decision),
  );
  const middleware = socketRateLimit({ consume }, USER, { probe: 'message.send' });
  let passed = false;
  middleware(packet as never, () => {
    passed = true;
  });
  // The decision settles in microtasks; a macrotask later the middleware has acted on it.
  await new Promise((resolve) => setImmediate(resolve));
  return { passed, consume };
}

describe('socketRateLimit', () => {
  it('passes an event without a policy and counts nothing', () => {
    const consume = vi.fn();
    const next = vi.fn();
    socketRateLimit({ consume }, USER, { probe: 'message.send' })(['other', {}], next);
    expect(next).toHaveBeenCalledWith();
    expect(consume).not.toHaveBeenCalled();
  });

  it('passes a limited event under its limit, counted for the socket user', async () => {
    const ack = vi.fn();
    const { passed, consume } = await deliver({ allowed: true }, ['probe', {}, ack]);
    expect(passed).toBe(true);
    expect(consume).toHaveBeenCalledWith('message.send', USER);
    expect(ack).not.toHaveBeenCalled();
  });

  it('answers the ack with the REST 429 body over the limit and drops the event', async () => {
    const ack = vi.fn();
    const { passed } = await deliver({ allowed: false, retryAfterMs: 2_500 }, ['probe', {}, ack]);
    expect(passed).toBe(false);
    expect(RateLimitedAck.parse(ack.mock.calls[0]![0])).toEqual({
      error: rateLimitedBody(2_500),
    });
  });

  it('drops an event without an ack silently over the limit', async () => {
    const { passed } = await deliver({ allowed: false, retryAfterMs: 2_000 }, ['probe', {}]);
    expect(passed).toBe(false);
  });

  it('drops the event and answers service.unavailable when Redis fails', async () => {
    const ack = vi.fn();
    const { passed } = await deliver(new Error('redis down'), ['probe', {}, ack]);
    expect(passed).toBe(false);
    expect(ack).toHaveBeenCalledWith({
      error: expect.objectContaining({ statusCode: 503, code: 'service.unavailable' }) as unknown,
    });
  });

  it('limits typing by default', async () => {
    const consume = vi.fn(() => Promise.resolve({ allowed: true } as const));
    const next = vi.fn();
    socketRateLimit({ consume }, USER)(['typing', {}], next);
    await vi.waitFor(() => {
      expect(next).toHaveBeenCalled();
    });
    expect(consume).toHaveBeenCalledWith('typing', USER);
  });
});
