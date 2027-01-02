import { type CreateGroupConversationRequest, WorkspaceSlug } from '@app/contracts';
import { describe, expect, it, vi } from 'vitest';
import type { AccessService } from '../../core/access/access.service.js';
import type { UserRateLimits } from '../../core/rate-limit/user-rate-limits.js';
import type { RealtimePublisher } from '../../core/realtime/realtime-publisher.js';
import { settingsStub } from '../../core/settings/settings.testing.js';
import type { VoiceRevocationService } from '../voice/voice-revocation.service.js';
import type { ChannelsRepository, KeyedGroupRow } from './channels.repository.js';
import { ChannelsService } from './channels.service.js';

const uuid = (n: number): string => `0193a4f2-7c1d-7b3e-8f00-${n.toString(16).padStart(12, '0')}`;
const WORKSPACE = uuid(1);
const AUTHOR = uuid(2);
const ANN = uuid(0xa);
const BORIS = uuid(0xb);
const VERA = uuid(0xc);
const GROUP = uuid(21);
const KEY = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const SLUG = WorkspaceSlug.parse('team');

type Created = Awaited<ReturnType<ChannelsRepository['createGroupConversation']>>;

/** A service over one stored group at most; `hidden`: lookups that do not see it yet. */
function setup({ hidden = 0 }: { hidden?: number } = {}) {
  let stored: KeyedGroupRow | null = null;
  let misses = hidden;
  const createGroupConversation = vi.fn<ChannelsRepository['createGroupConversation']>(
    (workspaceId, _author, _people, key) => {
      stored = {
        id: GROUP,
        type: 'GROUP',
        workspaceId,
        projectId: null,
        clientRequestHash: key?.clientRequestHash ?? null,
      };
      return Promise.resolve({ channelId: GROUP });
    },
  );
  const findGroupByClientRequestId = vi.fn<ChannelsRepository['findGroupByClientRequestId']>(() => {
    if (stored === null) return Promise.resolve(null);
    misses -= 1;
    return Promise.resolve(misses >= 0 ? null : stored);
  });
  const access = {
    getWorkspaceRole: vi.fn<AccessService['getWorkspaceRole']>().mockResolvedValue('MEMBER'),
    can: vi.fn<AccessService['can']>().mockResolvedValue(true),
  };
  const publishToChannel = vi
    .fn<RealtimePublisher['publishToChannel']>()
    .mockResolvedValue(undefined);
  const enforce = vi.fn<UserRateLimits['enforce']>().mockResolvedValue(undefined);
  const service = new ChannelsService(
    {
      findWorkspaceBySlug: vi.fn().mockResolvedValue({ id: WORKSPACE }),
      createGroupConversation,
      findGroupByClientRequestId,
    } as unknown as ChannelsRepository,
    access as unknown as AccessService,
    { publishToChannel } as unknown as RealtimePublisher,
    {} as VoiceRevocationService,
    settingsStub(),
    { enforce } as unknown as UserRateLimits,
  );
  const create = (change: Partial<CreateGroupConversationRequest> = {}) =>
    service.createGroupConversation(SLUG, AUTHOR, {
      userIds: [ANN, BORIS],
      clientRequestId: KEY,
      ...change,
    });
  const move = (workspaceId: string) => {
    if (stored) stored = { ...stored, workspaceId };
  };
  return { create, createGroupConversation, access, publishToChannel, move, enforce };
}

const keyUsed = (channelId: string | null) => ({
  status: 409,
  response: { statusCode: 409, code: 'channel.client_request_id_reused', channelId },
});

describe('a group created again under one key (UL-1038)', () => {
  it('is the first group, announced once, for the same people in any order and letter case', async () => {
    const { create, createGroupConversation, publishToChannel, access } = setup();
    expect(await create()).toEqual({ channelId: GROUP });
    expect(await create({ userIds: [BORIS.toUpperCase(), ANN] })).toEqual({ channelId: GROUP });
    expect(createGroupConversation).toHaveBeenCalledOnce();
    expect(publishToChannel).toHaveBeenCalledOnce();
    expect(access.can).toHaveBeenCalledWith({ id: AUTHOR }, 'channel.read', {
      channel: expect.objectContaining({ id: GROUP, type: 'GROUP' }) as unknown,
    });
  });

  it.each<[string, () => Promise<Created>]>([
    ['breaks the unique index', () => Promise.reject(new Error('unique violation'))],
    ['finds a person gone right after', () => Promise.resolve('member_not_found')],
  ])('is the group of a copy that won, when this one %s', async (_name, lose) => {
    const { create, createGroupConversation, publishToChannel } = setup({ hidden: 1 });
    await create();
    publishToChannel.mockClear();
    createGroupConversation.mockImplementationOnce(lose);
    expect(await create()).toEqual({ channelId: GROUP });
    expect(createGroupConversation).toHaveBeenCalledTimes(2);
    expect(publishToChannel).not.toHaveBeenCalled();
  });

  it('counts a new group only, and creates nothing over the limit (UL-920)', async () => {
    const { create, createGroupConversation, enforce } = setup();
    await create();
    await create();
    expect(enforce).toHaveBeenCalledExactlyOnceWith('create', AUTHOR);

    const refusal = new Error('429');
    const other = setup();
    other.enforce.mockRejectedValue(refusal);
    await expect(other.create()).rejects.toBe(refusal);
    expect(other.createGroupConversation).not.toHaveBeenCalled();
    expect(createGroupConversation).toHaveBeenCalledOnce();
  });

  it('is the group of a copy that won, when the limit refused this one (UL-920)', async () => {
    const { create, enforce } = setup({ hidden: 1 });
    await create();
    enforce.mockRejectedValueOnce(new Error('429'));
    expect(await create()).toEqual({ channelId: GROUP });
  });

  it('keeps the first error when nothing is stored under the key', async () => {
    const { create, createGroupConversation } = setup();
    const failure = new Error('no connection');
    createGroupConversation.mockRejectedValueOnce(failure);
    await expect(create()).rejects.toBe(failure);
    createGroupConversation.mockResolvedValueOnce('member_not_found');
    await expect(create()).rejects.toMatchObject({
      status: 404,
      response: { code: 'workspace.member_not_found' },
    });
  });

  it.each([
    ['another person', [ANN, VERA]],
    ['one more person', [ANN, BORIS, VERA]],
  ])('is refused with %s, and the refusal names the group', async (_name, userIds) => {
    const { create, createGroupConversation } = setup();
    await create();
    await expect(create({ userIds })).rejects.toMatchObject(keyUsed(GROUP));
    expect(createGroupConversation).toHaveBeenCalledOnce();
  });

  it('is refused without naming a group the author cannot read any more', async () => {
    const { create, access, createGroupConversation } = setup();
    await create();
    access.can.mockResolvedValue(false);
    await expect(create()).rejects.toMatchObject(keyUsed(null));
    await expect(create({ userIds: [ANN, VERA] })).rejects.toMatchObject(keyUsed(null));
    expect(createGroupConversation).toHaveBeenCalledOnce();
  });

  it('is refused without naming a group of another workspace', async () => {
    const { create, move } = setup();
    await create();
    move(uuid(9));
    await expect(create()).rejects.toMatchObject(keyUsed(null));
  });

  it('answers as to anybody outside when the author has left the workspace', async () => {
    const { create, access } = setup();
    await create();
    access.getWorkspaceRole.mockResolvedValue(null);
    await expect(create()).rejects.toMatchObject({
      status: 404,
      response: { code: 'workspace.not_found' },
    });
  });

  it.each([undefined, null])('is another group without a key (%s)', async (clientRequestId) => {
    const { create, createGroupConversation, publishToChannel } = setup();
    await create({ clientRequestId });
    await create({ clientRequestId });
    expect(createGroupConversation).toHaveBeenCalledTimes(2);
    expect(createGroupConversation.mock.calls[0]?.[3]).toBeUndefined();
    expect(publishToChannel).toHaveBeenCalledTimes(2);
  });
});
