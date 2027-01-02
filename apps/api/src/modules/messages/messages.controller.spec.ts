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
/** For the guard of the routes that carry `@RateLimit` (UL-920). */
const LIMITS = { provide: UserRateLimits, useValue: {} };

describe('MessagesController', () => {
  it('posts with the session user, key and body text and returns only the message', async () => {
    const create = vi.fn().mockResolvedValue({ message: { id: 'x' }, created: false });
    const moduleRef = await Test.createTestingModule({
      controllers: [MessagesController],
      providers: [{ provide: MessagesService, useValue: { create } }, LIMITS],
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
      .create({ channelId: CHANNEL }, { clientMsgId: KEY, body: 'hello', attachmentIds: [] }, user);

    expect(response).toEqual({ id: 'x' });
    expect(SESSION_USER).not.toBe(DEFAULT_AUTHOR_ID);
    expect(create).toHaveBeenCalledWith(CHANNEL, SESSION_USER, KEY, 'hello', undefined, []);
  });

  it('patches with the session user, message id, body and version and returns the updated message', async () => {
    const update = vi.fn().mockResolvedValue({ id: MESSAGE, body: 'edited' });
    const moduleRef = await Test.createTestingModule({
      controllers: [MessagesController],
      providers: [{ provide: MessagesService, useValue: { update } }, LIMITS],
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
      providers: [{ provide: MessagesService, useValue: { delete: remove } }, LIMITS],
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
