import { describe, expect, it, vi } from 'vitest';
import type { AccessService } from '../../core/access/access.service.js';
import type { AiRequestsRepository } from './ai-requests.repository.js';
import { AiScopeAccess, canReadSources, type ResolvedAiScope } from './ai-scope-access.js';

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

describe("the worker's look at a stored thread (UL-935)", () => {
  const scope: ResolvedAiScope = {
    workspaceId: 'w',
    projectId: 'p',
    channelId: 'c',
    rootMessageId: 'm',
  };

  it.each([
    // Role, channel, root; the answer.
    ['MEMBER', true, true, 'readable'],
    ['MEMBER', true, false, 'gone'],
    ['MEMBER', false, false, 'denied'],
    ['MEMBER', false, true, 'denied'],
    [null, true, false, 'denied'],
  ])('role %s, channel %s, root %s: %s', async (role, channel, root, expected) => {
    const isThreadRoot = vi.fn().mockResolvedValue(root);
    const access = new AiScopeAccess(
      { isThreadRoot } as unknown as AiRequestsRepository,
      {
        getWorkspaceRole: vi.fn().mockResolvedValue(role),
        can: vi.fn().mockResolvedValue(channel),
      } as unknown as AccessService,
    );

    await expect(access.stateOf('u', scope)).resolves.toBe(expected);
    await expect(access.canStillRead('u', scope)).resolves.toBe(expected === 'readable');
    // Without access nobody looks whether the thread is there.
    if (expected === 'denied') expect(isThreadRoot).not.toHaveBeenCalled();
  });

  it.each([
    ['the channel', [true, false], ['MEMBER', 'MEMBER']],
    ['the workspace', [true, true], ['MEMBER', null]],
  ])('is denied when %s is lost before the thread is found missing', async (_name, cans, roles) => {
    const can = vi.fn().mockResolvedValueOnce(cans[0]).mockResolvedValueOnce(cans[1]);
    const getWorkspaceRole = vi
      .fn()
      .mockResolvedValueOnce(roles[0])
      .mockResolvedValueOnce(roles[1]);
    const access = new AiScopeAccess(
      { isThreadRoot: vi.fn().mockResolvedValue(false) } as unknown as AiRequestsRepository,
      { can, getWorkspaceRole } as unknown as AccessService,
    );

    await expect(access.stateOf('u', scope)).resolves.toBe('denied');
  });
});
