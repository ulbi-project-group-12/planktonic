import { describe, expect, it, vi } from 'vitest';
import type { AccessService } from '../../core/access/access.service.js';
import type { AiRequestsRepository } from './ai-requests.repository.js';
import { AiScopeAccess, canReadSources } from './ai-scope-access.js';

describe('the sources of an answer (UL-397, UL-399)', () => {
  const listReadableChannelIds = vi.fn().mockResolvedValue(['c1', 'c2']);
  const listContentReadableProjectIds = vi.fn().mockResolvedValue(['p1']);
  const access = new AiScopeAccess(
    {} as AiRequestsRepository,
    { listReadableChannelIds, listContentReadableProjectIds } as unknown as AccessService,
  );

  it.each([
    [['c1', 'c2'], ['p1'], true],
    [[], [], true],
    [['c1', 'c3'], [], false],
    [['c1'], ['p1', 'p2'], false],
    // A project says nothing about a channel, nor the other way round.
    [['p1'], [], false],
    [[], ['c1'], false],
  ])('channels %j and projects %j: %s', async (channelIds, projectIds, expected) => {
    const readable = await access.listReadable('u', 'w');
    expect(canReadSources({ channelIds, projectIds }, readable)).toBe(expected);
    expect(listReadableChannelIds).toHaveBeenLastCalledWith({ id: 'u' }, 'w');
    expect(listContentReadableProjectIds).toHaveBeenLastCalledWith({ id: 'u' }, 'w');
  });
});
