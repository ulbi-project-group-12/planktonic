import { act, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { createStore } from 'zustand';
import { renderWithIntl } from '@/shared/lib/testing';
import type { VoiceRoomActions, VoiceRoomState } from '../model/voice-room-store';
import { VoiceRoomControls } from './voice-room-controls';

/** A store with the real state shape and spied actions, moved by the test. */
function fakeStore(state: Partial<VoiceRoomState> = {}) {
  const actions: VoiceRoomActions = {
    join: vi.fn(async () => {}),
    leave: vi.fn(async () => {}),
    toggleMic: vi.fn(async () => {}),
    startAudio: vi.fn(async () => {}),
    clearError: vi.fn(),
  };
  const store = createStore<VoiceRoomState & VoiceRoomActions>()(() => ({
    status: 'idle',
    workspaceSlug: null,
    channelId: null,
    micEnabled: false,
    audioBlocked: false,
    error: null,
    ...state,
    ...actions,
  }));
  return { store, actions };
}

const inCall = (channelId: string, extra: Partial<VoiceRoomState> = {}) => ({
  status: 'connected' as const,
  workspaceSlug: 'acme',
  channelId,
  micEnabled: true,
  ...extra,
});

describe('VoiceRoomControls', () => {
  it('joins the channel room', async () => {
    const { store, actions } = fakeStore();
    renderWithIntl(<VoiceRoomControls workspaceSlug="acme" channelId="c1" store={store} />);

    await userEvent.click(screen.getByRole('button', { name: 'Join voice' }));

    expect(actions.join).toHaveBeenCalledWith('acme', 'c1');
  });

  it('cannot join an archived channel', () => {
    const { store } = fakeStore();
    renderWithIntl(
      <VoiceRoomControls workspaceSlug="acme" channelId="c1" store={store} disabled />,
    );

    expect(screen.getByRole('button', { name: 'Join voice' })).toBeDisabled();
  });

  it('mutes, unmutes and leaves while in this channel', async () => {
    const { store, actions } = fakeStore(inCall('c1'));
    renderWithIntl(<VoiceRoomControls workspaceSlug="acme" channelId="c1" store={store} />);

    const mute = screen.getByRole('button', { name: 'Mute' });
    expect(mute).toHaveAttribute('aria-pressed', 'false');
    await userEvent.click(mute);
    expect(actions.toggleMic).toHaveBeenCalledTimes(1);

    act(() => {
      store.setState({ micEnabled: false });
    });
    expect(screen.getByRole('button', { name: 'Unmute' })).toHaveAttribute('aria-pressed', 'true');

    await userEvent.click(screen.getByRole('button', { name: 'Leave' }));
    expect(actions.leave).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: 'Join voice' })).toBeNull();
  });

  it('offers to move or leave a call that runs in another channel', async () => {
    const { store, actions } = fakeStore(inCall('c2'));
    renderWithIntl(<VoiceRoomControls workspaceSlug="acme" channelId="c1" store={store} />);

    expect(screen.queryByRole('button', { name: 'Mute' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Move call here' }));
    expect(actions.join).toHaveBeenCalledWith('acme', 'c1');

    await userEvent.click(screen.getByRole('button', { name: 'Leave call in another channel' }));
    expect(actions.leave).toHaveBeenCalledTimes(1);
  });

  it('asks for a click to turn on sound the browser blocked', async () => {
    const { store, actions } = fakeStore(inCall('c1', { audioBlocked: true }));
    renderWithIntl(<VoiceRoomControls workspaceSlug="acme" channelId="c1" store={store} />);

    await userEvent.click(screen.getByRole('button', { name: 'Turn on sound' }));

    expect(actions.startAudio).toHaveBeenCalledTimes(1);
  });

  it('explains a refused microphone in Russian too', () => {
    const { store } = fakeStore(inCall('c1', { micEnabled: false, error: 'micUnavailable' }));
    renderWithIntl(<VoiceRoomControls workspaceSlug="acme" channelId="c1" store={store} />, {
      locale: 'ru',
    });

    expect(screen.getByRole('alert')).toHaveTextContent(
      'Микрофон недоступен: разрешите доступ в браузере. Слушать можно и так.',
    );
  });
});
