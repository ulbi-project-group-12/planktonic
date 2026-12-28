import { CHANNEL_CHANGED_EVENT, ChannelChangedEvent } from '@app/contracts';
import { describe, expect, it, vi } from 'vitest';
import { RealtimeRelaySubscriber } from './realtime-relay.subscriber.js';
import {
  encodeRelayDisconnectSession,
  encodeRelayMessage,
  RT_RELAY_CHANNEL,
} from './relay-message.js';

const USER = '01936b2e-0000-7000-8000-0000000000aa';
const payload = ChannelChangedEvent.parse({
  workspaceSlug: 'team',
  channelId: '01936b2e-0000-7000-8000-000000000001',
});

function setup() {
  const emitLocal = vi.fn();
  const emitLocalToChannel = vi.fn(() => Promise.resolve());
  const emitLocalToTaskReaders = vi.fn(() => Promise.resolve());
  const emitLocalToPeople = vi.fn(() => Promise.resolve());
  const disconnectLocalSession = vi.fn();
  const subscriber = new RealtimeRelaySubscriber({
    emitLocal,
    emitLocalToChannel,
    emitLocalToTaskReaders,
    emitLocalToPeople,
    disconnectLocalSession,
  });
  return {
    emitLocal,
    emitLocalToChannel,
    emitLocalToTaskReaders,
    emitLocalToPeople,
    disconnectLocalSession,
    subscriber,
  };
}

describe('RealtimeRelaySubscriber', () => {
  it('subscribes the client to rt:relay and handles what arrives', async () => {
    const { emitLocal, subscriber } = setup();
    let listener: ((raw: string) => void) | undefined;
    const client = {
      on: vi.fn(),
      connect: vi.fn(() => Promise.resolve()),
      subscribe: vi.fn((channel: string, onMessage: (raw: string) => void) => {
        expect(channel).toBe(RT_RELAY_CHANNEL);
        listener = onMessage;
        return Promise.resolve();
      }),
    };
    await subscriber.start(client as never);
    expect(client.connect).toHaveBeenCalledOnce();

    listener?.(encodeRelayMessage({ room: `user:${USER}` }, CHANNEL_CHANGED_EVENT, payload));
    await vi.waitFor(() => {
      expect(emitLocal).toHaveBeenCalledWith(`user:${USER}`, CHANNEL_CHANGED_EVENT, payload);
    });
  });

  it('emits a channel event through the channel readers on this replica', async () => {
    const { emitLocal, emitLocalToChannel, subscriber } = setup();
    await subscriber.handle(
      encodeRelayMessage({ channelId: payload.channelId }, CHANNEL_CHANGED_EVENT, payload),
    );
    expect(emitLocalToChannel).toHaveBeenCalledWith(
      payload.channelId,
      CHANNEL_CHANGED_EVENT,
      payload,
    );
    expect(emitLocal).not.toHaveBeenCalled();
  });

  it('emits a task event through the task readers on this replica (UL-285)', async () => {
    const { emitLocalToChannel, emitLocalToTaskReaders, subscriber } = setup();
    const target = {
      projectId: '01936b2e-0000-7000-8000-0000000000bb',
      channelId: payload.channelId,
    };
    await subscriber.handle(encodeRelayMessage(target, CHANNEL_CHANGED_EVENT, payload));
    expect(emitLocalToTaskReaders).toHaveBeenCalledWith(target, CHANNEL_CHANGED_EVENT, payload);
    expect(emitLocalToChannel).not.toHaveBeenCalled();
  });

  it('emits an event for the people of a channel to them only (UL-330)', async () => {
    const { emitLocalToChannel, emitLocalToPeople, subscriber } = setup();
    const people = {
      channelId: payload.channelId,
      projectRepoId: '01936b2e-0000-7000-8000-0000000000bb',
    };
    await subscriber.handle(encodeRelayMessage({ people }, CHANNEL_CHANGED_EVENT, payload));
    expect(emitLocalToPeople).toHaveBeenCalledWith(people, CHANNEL_CHANGED_EVENT, payload);
    expect(emitLocalToChannel).not.toHaveBeenCalled();
  });

  it("disconnects only this replica's sockets for a session control message", async () => {
    const { emitLocal, emitLocalToChannel, disconnectLocalSession, subscriber } = setup();
    await subscriber.handle(encodeRelayDisconnectSession(USER));
    expect(disconnectLocalSession).toHaveBeenCalledWith(USER);
    expect(emitLocal).not.toHaveBeenCalled();
    expect(emitLocalToChannel).not.toHaveBeenCalled();
  });

  it('drops an invalid message without emitting', async () => {
    const { emitLocal, emitLocalToChannel, subscriber } = setup();
    await subscriber.handle('garbage');
    expect(emitLocal).not.toHaveBeenCalled();
    expect(emitLocalToChannel).not.toHaveBeenCalled();
  });

  it('never throws when the emit fails', async () => {
    const { emitLocalToChannel, subscriber } = setup();
    emitLocalToChannel.mockRejectedValueOnce(new Error('boom'));
    await expect(
      subscriber.handle(
        encodeRelayMessage({ channelId: payload.channelId }, CHANNEL_CHANGED_EVENT, payload),
      ),
    ).resolves.toBeUndefined();
  });
});
