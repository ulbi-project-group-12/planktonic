import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GetPinsResponse, MessageResponse, PinResponse } from '@app/contracts';
import { createQueryClient, getPinsListQueryKey } from '@/shared/api';
import { subscribeToChannelPins } from './live-pins';

const CHANNEL = '00000000-0000-7000-8000-000000000001';
const OTHER_CHANNEL = '00000000-0000-7000-8000-000000000009';

function message(id: string, overrides: Partial<MessageResponse> = {}): MessageResponse {
  return {
    id,
    seq: '1',
    channelId: CHANNEL,
    authorId: '00000000-0000-7000-8000-000000000002',
    clientMsgId: '019a8f00-0000-7000-8000-000000000004',
    body: 'hello',
    createdAt: '2026-12-10T09:00:00.000Z',
    version: 1,
    editedAt: null,
    deletedAt: null,
    deletedByModerator: false,
    ...overrides,
  };
}

function pin(id: string, channelId = CHANNEL): PinResponse {
  return {
    channelId,
    messageId: id,
    pinnedById: '00000000-0000-7000-8000-000000000002',
    pinnedAt: '2026-12-10T10:00:00.000Z',
    message: message(id, { channelId }),
  };
}

const A = '00000000-0000-7000-8000-00000000000a';
const B = '00000000-0000-7000-8000-00000000000b';

function fakeSocket() {
  const handlers = new Map<string, (payload: unknown) => void>();
  return {
    on: (event: string, handler: (payload: unknown) => void) => {
      handlers.set(event, handler);
    },
    off: (event: string) => {
      handlers.delete(event);
    },
    emit: (event: string, payload: unknown) => {
      handlers.get(event)?.(payload);
    },
    handlers,
  };
}

let unsubscribe: (() => void) | undefined;
afterEach(() => {
  unsubscribe?.();
  unsubscribe = undefined;
});

/** `null`: the list was never loaded. */
function setup(initial: GetPinsResponse | null = { pins: [pin(A)] }) {
  const queryClient = createQueryClient();
  const queryKey = getPinsListQueryKey(CHANNEL);
  if (initial !== null) queryClient.setQueryData(queryKey, initial);
  const invalidate = vi.spyOn(queryClient, 'invalidateQueries').mockResolvedValue(undefined);
  const socket = fakeSocket();
  unsubscribe = subscribeToChannelPins(
    CHANNEL,
    queryClient,
    socket as unknown as Parameters<typeof subscribeToChannelPins>[2],
  );
  const ids = () =>
    queryClient.getQueryData<GetPinsResponse>(queryKey)?.pins.map((item) => item.messageId);
  return { queryClient, queryKey, socket, ids, invalidate };
}

describe('subscribeToChannelPins', () => {
  it('puts a pin from another reader first', () => {
    const { socket, ids } = setup();

    socket.emit('pin:added', { pin: pin(B) });

    expect(ids()).toEqual([B, A]);
  });

  it('drops an unpinned message', () => {
    const { socket, ids } = setup({ pins: [pin(B), pin(A)] });

    socket.emit('pin:removed', { channelId: CHANNEL, messageId: B });

    expect(ids()).toEqual([A]);
  });

  it('drops the pin of a deleted message', () => {
    const { socket, ids } = setup();

    socket.emit('message:deleted', {
      message: message(A, { body: '', version: 2, deletedAt: '2026-12-10T11:00:00.000Z' }),
    });

    expect(ids()).toEqual([]);
  });

  it('refreshes the copy of an edited pinned message, never with an older version', () => {
    const { socket, queryClient, queryKey } = setup();
    const body = () => queryClient.getQueryData<GetPinsResponse>(queryKey)?.pins[0]?.message.body;

    socket.emit('message:updated', { message: message(A, { body: 'edited', version: 3 }) });
    expect(body()).toBe('edited');

    socket.emit('message:updated', { message: message(A, { body: 'stale', version: 2 }) });
    expect(body()).toBe('edited');
  });

  it('ignores other channels and invalid payloads', () => {
    const { socket, ids } = setup();

    socket.emit('pin:added', { pin: pin(B, OTHER_CHANNEL) });
    socket.emit('pin:removed', { channelId: OTHER_CHANNEL, messageId: A });
    socket.emit('pin:added', { pin: { messageId: B } });

    expect(ids()).toEqual([A]);
  });

  it('leaves a list that was never loaded alone', () => {
    const { socket, ids } = setup(null);

    socket.emit('pin:added', { pin: pin(B) });

    expect(ids()).toBeUndefined();
  });

  it('stops listening on unsubscribe', () => {
    const { socket } = setup();

    unsubscribe?.();
    unsubscribe = undefined;

    expect(socket.handlers.size).toBe(0);
  });

  it('reads a cached list again on subscribe: events were missed while the channel was closed', () => {
    const { invalidate, queryKey } = setup();

    expect(invalidate).toHaveBeenCalledWith({ queryKey }, { cancelRefetch: false });
  });

  it('refetches after patching a pin event, restarting a fetch in flight', () => {
    const { socket, invalidate, queryKey } = setup();
    invalidate.mockClear();

    socket.emit('pin:added', { pin: pin(B) });
    socket.emit('pin:removed', { channelId: CHANNEL, messageId: A });

    expect(invalidate).toHaveBeenCalledTimes(2);
    expect(invalidate).toHaveBeenLastCalledWith({ queryKey });
  });
});
