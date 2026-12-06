import type { MessageResponse } from '@app/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PROTOTYPE_CHANNEL_ID, type SendFailure } from '../model/feed';
import {
  classifySendError,
  fetchMessages,
  type SendErrorKind,
  SendMessageError,
  sendMessage,
} from './prototype-api';

const MESSAGE: MessageResponse = {
  id: '01900000-0000-7000-8000-000000000001',
  seq: '1',
  channelId: PROTOTYPE_CHANNEL_ID,
  authorId: '00000000-0000-7000-8000-0000000000aa',
  clientMsgId: '01900000-0000-7000-9000-000000000001',
  body: 'hello',
  createdAt: '2026-11-18T12:00:00.000Z',
  version: 1,
  editedAt: null,
  deletedAt: null,
  deletedByModerator: false,
};

const PAYLOAD = { clientMsgId: MESSAGE.clientMsgId, body: 'hello' };
const MESSAGES_URL = `/api/channels/${PROTOTYPE_CHANNEL_ID}/messages`;

function stubFetch(answer: () => Promise<Response>) {
  const fetchMock = vi.fn<typeof fetch>(() => answer());
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function raw(text: string, status: number): Response {
  return new Response(text, { status, headers: { 'content-type': 'application/json' } });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('sendMessage', () => {
  it('resolves a valid 201 to the parsed message with one JSON POST', async () => {
    const fetchMock = stubFetch(() => Promise.resolve(raw(JSON.stringify(MESSAGE), 201)));
    await expect(sendMessage(PROTOTYPE_CHANNEL_ID, PAYLOAD)).resolves.toEqual(MESSAGE);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe(MESSAGES_URL);
    expect(init?.method).toBe('POST');
    expect(init?.headers).toEqual({ 'content-type': 'application/json' });
    expect(init?.body).toBe(JSON.stringify(PAYLOAD));
  });

  it.each<{ name: string; error: Error; kind: SendErrorKind }>([
    { name: 'a network TypeError', error: new TypeError('Failed to fetch'), kind: 'network' },
    {
      name: 'a TimeoutError DOMException',
      error: new DOMException('The operation timed out.', 'TimeoutError'),
      kind: 'timeout',
    },
  ])('turns $name into a retryable $kind error', async ({ error, kind }) => {
    stubFetch(() => Promise.reject(error));
    const sending = sendMessage(PROTOTYPE_CHANNEL_ID, PAYLOAD);
    await expect(sending).rejects.toBeInstanceOf(SendMessageError);
    await expect(sending).rejects.toMatchObject({ kind, status: undefined, retryable: true });
  });

  it('rethrows any other fetch rejection unchanged', async () => {
    const error = new DOMException('Aborted', 'AbortError');
    stubFetch(() => Promise.reject(error));
    await expect(sendMessage(PROTOTYPE_CHANNEL_ID, PAYLOAD)).rejects.toBe(error);
  });

  it.each<{ status: number; kind: SendErrorKind; retryable: boolean }>([
    { status: 500, kind: 'server', retryable: true },
    { status: 503, kind: 'server', retryable: true },
    { status: 408, kind: 'server', retryable: true },
    { status: 429, kind: 'server', retryable: true },
    { status: 400, kind: 'rejected', retryable: false },
    { status: 404, kind: 'rejected', retryable: false },
    { status: 409, kind: 'rejected', retryable: false },
    { status: 413, kind: 'rejected', retryable: false },
    { status: 422, kind: 'rejected', retryable: false },
    { status: 200, kind: 'invalid-response', retryable: true },
    { status: 204, kind: 'invalid-response', retryable: true },
  ])('turns a $status into $kind (retryable: $retryable)', async ({ status, kind, retryable }) => {
    const body =
      status === 204 ? null : JSON.stringify(status === 200 ? MESSAGE : { message: 'x' });
    stubFetch(() => Promise.resolve(new Response(body, { status })));
    const sending = sendMessage(PROTOTYPE_CHANNEL_ID, PAYLOAD);
    await expect(sending).rejects.toBeInstanceOf(SendMessageError);
    await expect(sending).rejects.toMatchObject({ kind, status, retryable });
  });

  it('turns a 201 with an invalid message into a retryable invalid-response', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    stubFetch(() => Promise.resolve(raw(JSON.stringify({ id: 'nope' }), 201)));
    const sending = sendMessage(PROTOTYPE_CHANNEL_ID, PAYLOAD);
    await expect(sending).rejects.toBeInstanceOf(SendMessageError);
    await expect(sending).rejects.toMatchObject({
      kind: 'invalid-response',
      status: 201,
      retryable: true,
    });
    expect(warn).toHaveBeenCalledWith(
      'prototype: invalid POST message response',
      expect.anything(),
    );
  });

  it.each([
    { name: 'another clientMsgId', patch: { clientMsgId: '01900000-0000-7000-9000-0000000000ff' } },
    { name: 'another channel', patch: { channelId: '01900000-0000-7000-8000-0000000000ff' } },
  ])('turns a 201 for $name into a retryable invalid-response', async ({ patch }) => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    stubFetch(() => Promise.resolve(raw(JSON.stringify({ ...MESSAGE, ...patch }), 201)));
    const error: unknown = await sendMessage(PROTOTYPE_CHANNEL_ID, PAYLOAD).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(SendMessageError);
    expect(error).toMatchObject({ kind: 'invalid-response', status: 201, retryable: true });
  });

  it('accepts a 201 whose ids differ only in case', async () => {
    const upper = { ...PAYLOAD, clientMsgId: PAYLOAD.clientMsgId.toUpperCase() };
    stubFetch(() => Promise.resolve(raw(JSON.stringify(MESSAGE), 201)));
    await expect(sendMessage(PROTOTYPE_CHANNEL_ID.toUpperCase(), upper)).resolves.toEqual(MESSAGE);
  });

  it('turns a 201 with unparseable JSON into a retryable invalid-response', async () => {
    stubFetch(() => Promise.resolve(raw('not json', 201)));
    const sending = sendMessage(PROTOTYPE_CHANNEL_ID, PAYLOAD);
    await expect(sending).rejects.toBeInstanceOf(SendMessageError);
    await expect(sending).rejects.toMatchObject({
      kind: 'invalid-response',
      status: 201,
      retryable: true,
    });
  });
});

describe('classifySendError', () => {
  it.each<{ kind: SendErrorKind; status?: number; expected: SendFailure }>([
    { kind: 'network', expected: { retryable: true, reason: 'network' } },
    { kind: 'timeout', expected: { retryable: true, reason: 'timeout' } },
    {
      kind: 'server',
      status: 500,
      expected: { retryable: true, reason: 'unavailable', status: 500 },
    },
    {
      kind: 'server',
      status: 503,
      expected: { retryable: true, reason: 'unavailable', status: 503 },
    },
    {
      kind: 'server',
      status: 408,
      expected: { retryable: true, reason: 'unavailable', status: 408 },
    },
    {
      kind: 'server',
      status: 429,
      expected: { retryable: true, reason: 'unavailable', status: 429 },
    },
    { kind: 'server', expected: { retryable: true, reason: 'unavailable' } },
    {
      kind: 'rejected',
      status: 400,
      expected: { retryable: false, reason: 'rejected', status: 400 },
    },
    {
      kind: 'rejected',
      status: 404,
      expected: { retryable: false, reason: 'notFound', status: 404 },
    },
    {
      kind: 'rejected',
      status: 409,
      expected: { retryable: false, reason: 'keyReused', status: 409 },
    },
    {
      kind: 'rejected',
      status: 413,
      expected: { retryable: false, reason: 'tooLarge', status: 413 },
    },
    {
      kind: 'rejected',
      status: 403,
      expected: { retryable: false, reason: 'rejected', status: 403 },
    },
    // The status of an unexpected answer (a 201 with a bad body) says nothing to the user.
    {
      kind: 'invalid-response',
      status: 201,
      expected: { retryable: true, reason: 'invalidResponse' },
    },
  ])('maps $kind $status to $expected.reason', ({ kind, status, expected }) => {
    const error = new SendMessageError(kind, status === undefined ? {} : { status });
    expect(classifySendError(error)).toEqual(expected);
  });

  it.each([
    { name: 'a plain Error', error: new Error('server said: secret detail') },
    { name: 'a thrown string', error: 'boom' },
  ])('maps $name to a retryable generic reason', ({ error }) => {
    expect(classifySendError(error)).toEqual({ retryable: true, reason: 'unknown' });
  });
});

describe('fetchMessages', () => {
  it('sends afterSeq and limit and returns the page with hasMore', async () => {
    const fetchMock = stubFetch(() =>
      Promise.resolve(raw(JSON.stringify({ messages: [MESSAGE], hasMore: true }), 200)),
    );
    await expect(
      fetchMessages(PROTOTYPE_CHANNEL_ID, { afterSeq: '41', limit: '100' }),
    ).resolves.toEqual({ messages: [MESSAGE], hasMore: true });
    expect(fetchMock.mock.calls[0]?.[0]).toBe(`${MESSAGES_URL}?afterSeq=41&limit=100`);
  });

  it('without a query asks for the newest page', async () => {
    const fetchMock = stubFetch(() =>
      Promise.resolve(raw(JSON.stringify({ messages: [], hasMore: false }), 200)),
    );
    await fetchMessages(PROTOTYPE_CHANNEL_ID);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(MESSAGES_URL);
  });

  it('throws on a payload without hasMore (the pre-UL-130 shape)', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    stubFetch(() => Promise.resolve(raw(JSON.stringify({ messages: [MESSAGE] }), 200)));
    await expect(fetchMessages(PROTOTYPE_CHANNEL_ID)).rejects.toThrow('invalid payload');
  });

  it('throws on a message of another channel', async () => {
    const other = { ...MESSAGE, channelId: '00000000-0000-7000-8000-0000000000ff' };
    stubFetch(() =>
      Promise.resolve(raw(JSON.stringify({ messages: [other], hasMore: false }), 200)),
    );
    await expect(fetchMessages(PROTOTYPE_CHANNEL_ID)).rejects.toThrow('another channel');
  });

  it('throws on a non-2xx answer', async () => {
    stubFetch(() => Promise.resolve(raw('{}', 503)));
    await expect(fetchMessages(PROTOTYPE_CHANNEL_ID)).rejects.toThrow('503');
  });
});
