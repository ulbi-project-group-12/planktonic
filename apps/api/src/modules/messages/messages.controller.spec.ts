import { Test } from '@nestjs/testing';
import { describe, expect, it, vi } from 'vitest';
import { UserRateLimits } from '../../core/rate-limit/user-rate-limits.js';
import { DEFAULT_AUTHOR_ID } from './default-author.js';
import { MessagesController } from './messages.controller.js';
import { MessagesService } from './messages.service.js';

const CHANNEL = '00000000-0000-7000-8000-000000000001';
const MESSAGE = '019a8f00-0000-7000-8000-000000000003';
const KEY = '019a8f00-0000-7000-8000-000000000004';
const SESSION_USER = '019a8f00-0000-7000-8000-000000000009';
// The send limit's guard is resolved with the controller; these tests call the methods directly.
const RATE_LIMITS = { provide: UserRateLimits, useValue: { consume: vi.fn() } };

describe('MessagesController', () => {
  it('posts with the session user, key and body text and returns only the message', async () => {
    const create = vi.fn().mockResolvedValue({ message: { id: 'x' }, created: false });
    const moduleRef = await Test.createTestingModule({
      controllers: [MessagesController],
      providers: [{ provide: MessagesService, useValue: { create } }, RATE_LIMITS],
    }).compile();

    // Not the prototype's fixed author: a regression back to DEFAULT_AUTHOR_ID must fail here.
    const user = {
      id: SESSION_USER,
      name: 'Ada',
      email: 'ada@example.com',
      tz: 'UTC',
      locale: null,
      emailVerified: true,
    };
    const response = await moduleRef
      .get(MessagesController)
      .create({ channelId: CHANNEL }, { clientMsgId: KEY, body: 'hello' }, user);

    expect(response).toEqual({ id: 'x' });
    expect(SESSION_USER).not.toBe(DEFAULT_AUTHOR_ID);
    expect(create).toHaveBeenCalledWith(CHANNEL, SESSION_USER, KEY, 'hello');
  });

  it('patches with the session user, message id, body and version and returns the updated message', async () => {
    const update = vi.fn().mockResolvedValue({ id: MESSAGE, body: 'edited' });
    const moduleRef = await Test.createTestingModule({
      controllers: [MessagesController],
      providers: [{ provide: MessagesService, useValue: { update } }, RATE_LIMITS],
    }).compile();

    const user = {
      id: SESSION_USER,
      name: 'Ada',
      email: 'ada@example.com',
      tz: 'UTC',
      locale: null,
      emailVerified: true,
    };
    const response = await moduleRef
      .get(MessagesController)
      .update({ channelId: CHANNEL, messageId: MESSAGE }, { body: 'edited', version: 2 }, user);

    expect(response).toEqual({ id: MESSAGE, body: 'edited' });
    expect(update).toHaveBeenCalledWith(CHANNEL, MESSAGE, SESSION_USER, 'edited', 2);
  });

  it('deletes with the session user and message id and returns the deleted message', async () => {
    const remove = vi.fn().mockResolvedValue({
      id: MESSAGE,
      body: '',
      deletedAt: '2026-12-05T10:00:00.000Z',
    });
    const moduleRef = await Test.createTestingModule({
      controllers: [MessagesController],
      providers: [{ provide: MessagesService, useValue: { delete: remove } }, RATE_LIMITS],
    }).compile();

    const user = {
      id: SESSION_USER,
      name: 'Ada',
      email: 'ada@example.com',
      tz: 'UTC',
      locale: null,
      emailVerified: true,
    };
    const response = await moduleRef
      .get(MessagesController)
      .delete({ channelId: CHANNEL, messageId: MESSAGE }, user);

    expect(response).toEqual({
      id: MESSAGE,
      body: '',
      deletedAt: '2026-12-05T10:00:00.000Z',
    });
    expect(remove).toHaveBeenCalledWith(CHANNEL, MESSAGE, SESSION_USER);
  });
});
