import type { ExecutionContext } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants.js';
import { Reflector } from '@nestjs/core';
import { describe, expect, it, vi } from 'vitest';
import { RateLimitGuard } from '../../core/rate-limit/rate-limit.guard.js';
import type { UserRateLimits } from '../../core/rate-limit/user-rate-limits.js';
import { SearchController } from './search.controller.js';

describe('SearchController.messages', () => {
  it('counts every search against the policy `search` of the caller (UL-907)', async () => {
    const handler = Reflect.get(SearchController.prototype, 'messages') as () => unknown;
    expect(Reflect.getMetadata(GUARDS_METADATA, handler)).toContain(RateLimitGuard);

    const consume = vi.fn<UserRateLimits['consume']>().mockResolvedValue({ allowed: true });
    const context = {
      getHandler: () => handler,
      switchToHttp: () => ({ getRequest: () => ({ user: { id: 'u' } }) }),
    } as unknown as ExecutionContext;
    const limits = { consume } as unknown as UserRateLimits;
    await expect(new RateLimitGuard(new Reflector(), limits).canActivate(context)).resolves.toBe(
      true,
    );
    expect(consume).toHaveBeenCalledExactlyOnceWith('search', 'u');
  });
});
