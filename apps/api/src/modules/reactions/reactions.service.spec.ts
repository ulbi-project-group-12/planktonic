import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AccessService } from '../../core/access/access.service.js';
import { RealtimePublisher } from '../../core/realtime/realtime-publisher.js';
import { ReactionsRepository } from './reactions.repository.js';
import { ReactionsService } from './reactions.service.js';

const CHANNEL = '00000000-0000-7000-8000-000000000001';
const USER = '00000000-0000-7000-8000-000000000002';
const MESSAGE = '00000000-0000-7000-8000-000000000003';

const channel = {
  id: CHANNEL,
  type: 'PUBLIC' as const,
  workspaceId: '00000000-0000-7000-8000-000000000005',
  projectId: '00000000-0000-7000-8000-000000000006',
  name: 'channel',
  description: '',
  archivedAt: null,
};

const assertCanRead = vi.fn<AccessService['assertCanRead']>();
const can = vi.fn<AccessService['can']>();
const publishToChannel = vi.fn();
const repository = {
  findMessage: vi.fn<ReactionsRepository['findMessage']>(),
  add: vi.fn<ReactionsRepository['add']>(),
  remove: vi.fn<ReactionsRepository['remove']>(),
  summarize: vi.fn<ReactionsRepository['summarize']>(),
};

let service: ReactionsService;

beforeEach(async () => {
  assertCanRead.mockReset().mockResolvedValue(channel);
  can.mockReset().mockResolvedValue(true);
  repository.findMessage
    .mockReset()
    .mockResolvedValue({ id: MESSAGE, channelId: CHANNEL, parentId: null, deletedAt: null });
  repository.add.mockReset().mockResolvedValue('added');
  repository.remove.mockReset().mockResolvedValue(true);
  publishToChannel.mockReset().mockResolvedValue(undefined);
  repository.summarize
    .mockReset()
    .mockResolvedValue(new Map([[MESSAGE, [{ emoji: '👍', count: 1, mine: true }]]]));
  const moduleRef = await Test.createTestingModule({
    providers: [
      ReactionsService,
      { provide: ReactionsRepository, useValue: repository },
      { provide: AccessService, useValue: { assertCanRead, can } },
      { provide: RealtimePublisher, useValue: { publishToChannel } },
    ],
  }).compile();
  service = moduleRef.get(ReactionsService);
});

describe('ReactionsService', () => {
  it('puts the reaction and answers with the summary after it', async () => {
    const result = await service.add(CHANNEL, MESSAGE, USER, '👍');

    expect(assertCanRead).toHaveBeenCalledWith({ id: USER }, CHANNEL);
    expect(can).toHaveBeenCalledWith({ id: USER }, 'channel.message.send', { channel });
    expect(repository.add).toHaveBeenCalledWith(MESSAGE, USER, '👍');
    expect(repository.summarize).toHaveBeenCalledWith([MESSAGE], USER);
    expect(result).toEqual({
      messageId: MESSAGE,
      reactions: [{ emoji: '👍', count: 1, mine: true }],
    });
  });

  it('takes the reaction back and answers with an empty summary when none is left', async () => {
    repository.summarize.mockResolvedValue(new Map());

    const result = await service.remove(CHANNEL, MESSAGE, USER, '👍');

    expect(repository.remove).toHaveBeenCalledWith(MESSAGE, USER, '👍');
    expect(result).toEqual({ messageId: MESSAGE, reactions: [] });
  });

  it('uses the stored lowercase id when the path came in upper case', async () => {
    await service.add(CHANNEL.toUpperCase(), MESSAGE.toUpperCase(), USER, '👍');

    expect(repository.add).toHaveBeenCalledWith(MESSAGE, USER, '👍');
  });

  it('propagates 404 for a channel the caller cannot read, touching nothing', async () => {
    assertCanRead.mockRejectedValue(new NotFoundException());

    await expect(service.add(CHANNEL, MESSAGE, USER, '👍')).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(repository.add).not.toHaveBeenCalled();
  });

  it.each([
    ['missing', null],
    [
      'in another channel',
      {
        id: MESSAGE,
        channelId: '00000000-0000-7000-8000-000000000009',
        parentId: null,
        deletedAt: null,
      },
    ],
    ['deleted', { id: MESSAGE, channelId: CHANNEL, parentId: null, deletedAt: new Date() }],
    [
      'a thread reply',
      {
        id: MESSAGE,
        channelId: CHANNEL,
        parentId: '00000000-0000-7000-8000-00000000000a',
        deletedAt: null,
      },
    ],
  ])('is 404 message.not_found for a message that is %s', async (_, found) => {
    repository.findMessage.mockResolvedValue(found);

    const failure = service.add(CHANNEL, MESSAGE, USER, '👍');
    await expect(failure).rejects.toBeInstanceOf(NotFoundException);
    await expect(failure).rejects.toMatchObject({ response: { code: 'message.not_found' } });
    await expect(service.remove(CHANNEL, MESSAGE, USER, '👍')).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(repository.add).not.toHaveBeenCalled();
    expect(repository.remove).not.toHaveBeenCalled();
  });

  it('is 404 when the message disappears between the check and the insert', async () => {
    repository.add.mockResolvedValue('missing');

    await expect(service.add(CHANNEL, MESSAGE, USER, '👍')).rejects.toMatchObject({
      response: { code: 'message.not_found' },
    });
    expect(repository.summarize).not.toHaveBeenCalled();
  });

  it('is 403 message.react_forbidden where the caller may read but not send', async () => {
    can.mockResolvedValue(false);

    const add = service.add(CHANNEL, MESSAGE, USER, '👍');
    await expect(add).rejects.toBeInstanceOf(ForbiddenException);
    await expect(add).rejects.toMatchObject({ response: { code: 'message.react_forbidden' } });
    await expect(service.remove(CHANNEL, MESSAGE, USER, '👍')).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(repository.add).not.toHaveBeenCalled();
    expect(repository.remove).not.toHaveBeenCalled();
  });

  describe('reaction:changed (UL-247)', () => {
    it('announces a put with the counts and without mine', async () => {
      await service.add(CHANNEL, MESSAGE, USER, '👍');

      expect(publishToChannel).toHaveBeenCalledWith(CHANNEL, 'reaction:changed', {
        channelId: CHANNEL,
        messageId: MESSAGE,
        actorId: USER,
        emoji: '👍',
        added: true,
        actorReacted: true,
        reactions: [{ emoji: '👍', count: 1 }],
      });
    });

    it("takes actorReacted from the counts' read, not from the operation", async () => {
      // Another tab of the actor took 👍 back and someone else put it before the counts were read.
      repository.summarize.mockResolvedValue(
        new Map([[MESSAGE, [{ emoji: '👍', count: 1, mine: false }]]]),
      );

      await service.add(CHANNEL, MESSAGE, USER, '👍');

      expect(publishToChannel).toHaveBeenCalledWith(
        CHANNEL,
        'reaction:changed',
        expect.objectContaining({ added: true, actorReacted: false }),
      );
    });

    it('announces a take-back', async () => {
      repository.summarize.mockResolvedValue(new Map());

      await service.remove(CHANNEL, MESSAGE, USER, '👍');

      expect(publishToChannel).toHaveBeenCalledWith(CHANNEL, 'reaction:changed', {
        channelId: CHANNEL,
        messageId: MESSAGE,
        actorId: USER,
        emoji: '👍',
        added: false,
        actorReacted: false,
        reactions: [],
      });
    });

    it('announces nothing for a repeated put or a take-back of a missing reaction', async () => {
      repository.add.mockResolvedValue('unchanged');
      repository.remove.mockResolvedValue(false);

      await service.add(CHANNEL, MESSAGE, USER, '👍');
      await service.remove(CHANNEL, MESSAGE, USER, '🎉');

      expect(publishToChannel).not.toHaveBeenCalled();
    });

    it('announces nothing when the reaction is refused', async () => {
      can.mockResolvedValue(false);

      await expect(service.add(CHANNEL, MESSAGE, USER, '👍')).rejects.toBeInstanceOf(
        ForbiddenException,
      );

      expect(publishToChannel).not.toHaveBeenCalled();
    });
  });
});
