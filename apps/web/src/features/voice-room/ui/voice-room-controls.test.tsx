import { act, fireEvent, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createStore } from 'zustand';
import { renderWithIntl } from '@/shared/lib/testing';
import type {
  VoiceError,
  VoiceRoomActions,
  VoiceRoomState,
  VoiceRoomStore,
} from '../model/voice-room-store';
import { VoiceRoomControls } from './voice-room-controls';

/** A store with the real state shape and spied actions, moved by the test. */
function fakeStore(state: Partial<VoiceRoomState> = {}) {
  const actions: VoiceRoomActions = {
    join: vi.fn(async () => {}),
    leave: vi.fn(async () => {}),
    toggleMic: vi.fn(async () => {}),
    retryMic: vi.fn(async () => {}),
    startAudio: vi.fn(async () => {}),
    toggleScreenShare: vi.fn(async () => {}),
    clearError: vi.fn(),
  };
  const store = createStore<VoiceRoomState & VoiceRoomActions>()(() => ({
    status: 'idle',
    workspaceSlug: null,
    channelId: null,
    micEnabled: false,
    audioBlocked: false,
    error: null,
    errorChannelId: null,
    screenSharing: false,
    screenPending: false,
    room: null,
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
  it.each([
    ['Join voice', {}],
    ['Move call here', inCall('other')],
  ])('does not describe %s as Leave', async (name, state) => {
    const { store } = fakeStore(state);
    renderWithIntl(<VoiceRoomControls workspaceSlug="acme" channelId="c1" store={store} />);
    const button = screen.getByRole('button', { name });

    act(() => {
      button.focus();
    });
    await userEvent.hover(button);

    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
    expect(button).not.toHaveAccessibleDescription();
  });

  it('does not leave on the second click of a double click on Join', async () => {
    const { store, actions } = fakeStore();
    vi.mocked(actions.join).mockImplementation(() => {
      store.setState(inCall('c1', { status: 'connecting' }));
      return Promise.resolve();
    });
    renderWithIntl(<VoiceRoomControls workspaceSlug="acme" channelId="c1" store={store} />);
    const user = userEvent.setup();

    await user.dblClick(screen.getByRole('button', { name: 'Join voice' }));
    expect(actions.join).toHaveBeenCalledTimes(1);
    expect(actions.leave).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Leave' }));
    expect(actions.leave).toHaveBeenCalledTimes(1);
  });

  it('does not rejoin on the second click of a double click on Leave', async () => {
    const { store, actions } = fakeStore(inCall('c1'));
    vi.mocked(actions.leave).mockImplementation(() => {
      store.setState({ status: 'idle', channelId: null });
      return Promise.resolve();
    });
    renderWithIntl(<VoiceRoomControls workspaceSlug="acme" channelId="c1" store={store} />);

    await userEvent.dblClick(screen.getByRole('button', { name: 'Leave' }));

    expect(actions.leave).toHaveBeenCalledTimes(1);
    expect(actions.join).not.toHaveBeenCalled();

    // The user ended this call: a click of its own joins at once.
    fireEvent.click(screen.getByRole('button', { name: 'Join voice' }), { detail: 1 });
    expect(actions.join).toHaveBeenCalledTimes(1);
  });

  describe('after a call ended by itself', () => {
    afterEach(() => {
      vi.clearAllTimers();
      vi.useRealTimers();
    });

    const end = (store: VoiceRoomStore, error: VoiceError, channelId = 'c1') => {
      act(() => {
        store.setState({
          status: 'idle',
          channelId: null,
          error,
          errorChannelId: channelId,
        });
      });
    };

    it.each([
      ['a drop', 'dropped', 'c1'],
      ['a failed join', 'connectFailed', 'c1'],
      ['a removal', 'removed', 'c1'],
      ['a join from elsewhere', 'duplicate', 'c1'],
      ['a drop of a call in another channel', 'dropped', 'other'],
    ] as const)('ignores Join for a moment after %s', (_case, error, callChannel) => {
      vi.useFakeTimers();
      const { store, actions } = fakeStore(inCall(callChannel));
      renderWithIntl(<VoiceRoomControls workspaceSlug="acme" channelId="c1" store={store} />);

      end(store, error, callChannel);
      const join = screen.getByRole('button', { name: 'Join voice' });
      act(() => {
        vi.advanceTimersByTime(599);
      });
      // A pointer click and a key press (`detail` 0): focus stays on the button that was Leave.
      fireEvent.click(join, { detail: 1 });
      fireEvent.click(join, { detail: 0 });
      expect(actions.join).not.toHaveBeenCalled();

      act(() => {
        vi.advanceTimersByTime(1);
      });
      fireEvent.click(join, { detail: 1 });
      expect(actions.join).toHaveBeenCalledTimes(1);
    });

    // A browser counts fast clicks as one series (`detail` 1, 2, …), ignored ones included.
    it('joins on a later click of a series whose first one was ignored', () => {
      vi.useFakeTimers();
      const { store, actions } = fakeStore(inCall('c1'));
      renderWithIntl(<VoiceRoomControls workspaceSlug="acme" channelId="c1" store={store} />);
      end(store, 'dropped');
      const join = screen.getByRole('button', { name: 'Join voice' });

      act(() => {
        vi.advanceTimersByTime(300);
      });
      fireEvent.click(join, { detail: 1 });
      act(() => {
        vi.advanceTimersByTime(400);
      });
      fireEvent.click(join, { detail: 2 });
      fireEvent.click(join, { detail: 3 });

      expect(actions.join).toHaveBeenCalledTimes(1);
    });

    it('joins a series that started on another button, whatever an earlier one did', () => {
      vi.useFakeTimers();
      const { store, actions } = fakeStore(inCall('c1'));
      renderWithIntl(<VoiceRoomControls workspaceSlug="acme" channelId="c1" store={store} />);
      fireEvent.click(screen.getByRole('button', { name: 'Leave' }), { detail: 1 });
      // Clicking Mute when the call drops: Join comes under the pointer in the same series.
      fireEvent.click(screen.getByRole('button', { name: 'Mute' }), { detail: 1 });
      end(store, 'dropped');
      act(() => {
        vi.advanceTimersByTime(600);
      });

      fireEvent.click(screen.getByRole('button', { name: 'Join voice' }), { detail: 2 });

      expect(actions.join).toHaveBeenCalledTimes(1);
    });

    it('lets go of Join even when the system clock was set back', () => {
      vi.useFakeTimers();
      const { store, actions } = fakeStore(inCall('c1'));
      renderWithIntl(<VoiceRoomControls workspaceSlug="acme" channelId="c1" store={store} />);
      end(store, 'dropped');

      vi.setSystemTime(Date.now() - 3_600_000);
      act(() => {
        vi.advanceTimersByTime(600);
      });
      fireEvent.click(screen.getByRole('button', { name: 'Join voice' }), { detail: 1 });

      expect(actions.join).toHaveBeenCalledTimes(1);
    });

    it('ignores Join again for the same moment', () => {
      vi.useFakeTimers();
      const { store, actions } = fakeStore(inCall('c1'));
      renderWithIntl(<VoiceRoomControls workspaceSlug="acme" channelId="c1" store={store} />);

      end(store, 'dropped');
      const again = screen.getByRole('button', { name: 'Join again' });
      fireEvent.click(again);
      expect(actions.join).not.toHaveBeenCalled();

      act(() => {
        vi.advanceTimersByTime(600);
      });
      fireEvent.click(again);
      expect(actions.join).toHaveBeenCalledTimes(1);
    });
  });

  it.each([
    ['Leave', inCall('c1')],
    ['Join voice', {}],
    ['Join again', { error: 'dropped' as const, errorChannelId: 'c1' }],
  ])('presses %s once for a held key', async (name, state) => {
    const { store, actions } = fakeStore(state);
    renderWithIntl(<VoiceRoomControls workspaceSlug="acme" channelId="c1" store={store} />);
    const button = screen.getByRole('button', { name });
    const action = name === 'Leave' ? actions.leave : actions.join;

    // A browser clicks on every repeated keydown of Enter unless it is prevented.
    expect(fireEvent.keyDown(button, { key: 'Enter', repeat: true })).toBe(false);
    expect(fireEvent.keyDown(button, { key: 'Enter' })).toBe(true);

    button.focus();
    await userEvent.keyboard('{Enter}');
    expect(action).toHaveBeenCalledTimes(1);
    button.focus();
    await userEvent.keyboard(' ');
    expect(action).toHaveBeenCalledTimes(2);
  });

  it('lets a call be left after the channel was archived under it', () => {
    const { store } = fakeStore(inCall('c1'));
    renderWithIntl(
      <VoiceRoomControls workspaceSlug="acme" channelId="c1" store={store} disabled />,
    );

    expect(screen.getByRole('button', { name: 'Leave' })).toBeEnabled();
  });

  it('puts Turn on sound under the buttons of a wide screen, where it moves none', () => {
    const { store } = fakeStore(inCall('c1', { audioBlocked: true }));
    renderWithIntl(<VoiceRoomControls workspaceSlug="acme" channelId="c1" store={store} />);

    expect(screen.getByRole('button', { name: 'Turn on sound' }).parentElement).toHaveClass(
      'desktop-s:order-last',
      'desktop-s:basis-full',
    );
  });

  it('shows the call buttons as named icons with tooltips, on one DOM node from Join', async () => {
    const { store } = fakeStore();
    renderWithIntl(<VoiceRoomControls workspaceSlug="acme" channelId="c1" store={store} />);
    const join = screen.getByRole('button', { name: 'Join voice' });
    // Outside a call the words stay on a wide screen.
    expect(within(join).getByText('Join voice')).not.toHaveClass('sr-only');

    act(() => {
      store.setState(inCall('c1'));
    });
    expect(screen.getByRole('button', { name: 'Leave' })).toBe(join);
    expect(join).toHaveAttribute('data-palette', 'danger');
    for (const name of ['Leave', 'Mute', 'Share screen']) {
      const button = screen.getByRole('button', { name });
      expect(within(button).getByText(name)).toHaveClass('sr-only');
      act(() => {
        button.focus();
      });
      expect(await screen.findByRole('tooltip')).toHaveTextContent(name);
      act(() => {
        button.blur();
      });
    }
  });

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

    await userEvent.click(screen.getByRole('button', { name: 'Mute' }));
    expect(actions.toggleMic).toHaveBeenCalledTimes(1);

    act(() => {
      store.setState({ micEnabled: false });
    });
    expect(screen.getByRole('button', { name: 'Unmute' })).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Leave' }));
    expect(actions.leave).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: 'Join voice' })).toBeNull();
  });

  it('keeps keyboard focus on the first button when Join turns into Leave', () => {
    const { store } = fakeStore();
    renderWithIntl(<VoiceRoomControls workspaceSlug="acme" channelId="c1" store={store} />);
    const join = screen.getByRole('button', { name: 'Join voice' });
    join.focus();

    act(() => {
      store.setState(inCall('c1'));
    });

    const leave = screen.getByRole('button', { name: 'Leave' });
    expect(leave).toBe(join);
    expect(leave).toHaveFocus();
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

  it('explains a refused microphone, keeps the user listening and retries from a click', async () => {
    const { store, actions } = fakeStore(
      inCall('c1', { micEnabled: false, error: 'micDenied', errorChannelId: 'c1' }),
    );
    renderWithIntl(<VoiceRoomControls workspaceSlug="acme" channelId="c1" store={store} />);

    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('Microphone access is blocked. Allow it for this site');
    expect(screen.getByRole('button', { name: 'Leave' })).toBeInTheDocument();
    expect(within(alert).queryByRole('button', { name: 'Join again' })).toBeNull();

    await userEvent.click(within(alert).getByRole('button', { name: 'Try again' }));
    expect(actions.retryMic).toHaveBeenCalledTimes(1);
  });

  it('moves focus to the first button when Join again starts the call', async () => {
    const { store, actions } = fakeStore({ error: 'dropped', errorChannelId: 'c1' });
    vi.mocked(actions.join).mockImplementation(() => {
      store.setState({ ...inCall('c1'), error: null, errorChannelId: null });
      return Promise.resolve();
    });
    renderWithIntl(<VoiceRoomControls workspaceSlug="acme" channelId="c1" store={store} />);

    await userEvent.click(screen.getByRole('button', { name: 'Join again' }));

    expect(screen.getByRole('button', { name: 'Leave' })).toHaveFocus();
  });

  it('moves focus to the microphone button once Try again works', async () => {
    const { store, actions } = fakeStore(
      inCall('c1', { micEnabled: false, error: 'micDenied', errorChannelId: 'c1' }),
    );
    vi.mocked(actions.retryMic).mockImplementation(() => {
      store.setState({ micEnabled: true, error: null, errorChannelId: null });
      return Promise.resolve();
    });
    renderWithIntl(<VoiceRoomControls workspaceSlug="acme" channelId="c1" store={store} />);

    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));

    expect(screen.getByRole('button', { name: 'Mute' })).toHaveFocus();
  });

  it('is busy and ignores more presses while Try again runs, and keeps the focus', async () => {
    const { store, actions } = fakeStore(
      inCall('c1', { micEnabled: false, error: 'micDenied', errorChannelId: 'c1' }),
    );
    let settle = () => {};
    vi.mocked(actions.retryMic).mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          settle = resolve;
        }),
    );
    renderWithIntl(<VoiceRoomControls workspaceSlug="acme" channelId="c1" store={store} />);

    const retry = screen.getByRole('button', { name: 'Try again' });
    await userEvent.dblClick(retry);
    await userEvent.keyboard('{Enter}');
    expect(actions.retryMic).toHaveBeenCalledTimes(1);
    expect(retry).toHaveAttribute('aria-disabled', 'true');
    expect(retry).toHaveAttribute('aria-busy', 'true');
    expect(retry).toHaveFocus();

    // Refused again: the button works once more.
    await act(async () => {
      settle();
      await Promise.resolve();
    });
    expect(retry).not.toHaveAttribute('aria-disabled');
    expect(retry).not.toHaveAttribute('aria-busy');
    await userEvent.click(retry);
    expect(actions.retryMic).toHaveBeenCalledTimes(2);
  });

  it('puts Try again first in the narrow line, away from Mark all read', () => {
    // jsdom has no layout. At the end of the line the unread bar's Mark all read took the
    // button's place when the microphone started, and a second tap lost the unread marks.
    const { store } = fakeStore(
      inCall('c1', { micEnabled: false, error: 'micDenied', errorChannelId: 'c1' }),
    );
    renderWithIntl(<VoiceRoomControls workspaceSlug="acme" channelId="c1" store={store} />);

    expect(screen.getByRole('button', { name: 'Try again' })).toHaveClass(
      'max-desktop-s:order-first',
    );
  });

  it('explains a refused microphone in Russian too', () => {
    const { store } = fakeStore(
      inCall('c1', { micEnabled: false, error: 'micDenied', errorChannelId: 'c1' }),
    );
    renderWithIntl(<VoiceRoomControls workspaceSlug="acme" channelId="c1" store={store} />, {
      locale: 'ru',
    });

    expect(screen.getByRole('alert')).toHaveTextContent('Доступ к микрофону запрещён.');
  });

  it.each(['micDenied', 'micNotFound', 'micInUse', 'micUnavailable'] as const)(
    'names the retry button in the %s text, with its arrow for a narrow screen',
    (error) => {
      const { store } = fakeStore(inCall('c1', { micEnabled: false, error, errorChannelId: 'c1' }));
      renderWithIntl(<VoiceRoomControls workspaceSlug="acme" channelId="c1" store={store} />, {
        locale: 'ru',
      });

      const alert = screen.getByRole('alert');
      const arrow = within(alert).getByRole('img', { name: 'Повторить' });
      expect(arrow).toHaveClass('lucide-rotate-ccw');
      // Two texts, one per width: only one of them is ever displayed, or read out.
      expect(arrow.closest('.desktop-s\\:hidden')).not.toBeNull();
      expect(within(alert).getByText(/нажмите «Повторить»/i)).toHaveClass('max-desktop-s:hidden');
      expect(
        within(alert)
          .getByRole('button', { name: 'Повторить' })
          .querySelector('.lucide-rotate-ccw'),
      ).not.toBeNull();
    },
  );

  it('keeps the place of the call summary button empty after a dropped call', () => {
    const { store } = fakeStore({ error: 'dropped', errorChannelId: 'c1' });
    renderWithIntl(<VoiceRoomControls workspaceSlug="acme" channelId="c1" store={store} />);

    expect(screen.getByRole('group', { name: 'Voice room' })).toHaveClass(
      'max-desktop-s:not-[:has(+button)]:mr-13',
    );
  });

  // jsdom has no layout, and e2e has no LiveKit to connect a call with, so this holds the classes
  // that keep the buttons at the start of the narrow row. With `justify-end` they moved by
  // hundreds of pixels when the status text went, and a tap for Share hit Leave (UL-853).
  it.each(['connecting', 'connected', 'reconnecting'] as const)(
    'keeps the narrow row of buttons at its start while %s',
    (status) => {
      const { store } = fakeStore(inCall('c1', { status }));
      renderWithIntl(<VoiceRoomControls workspaceSlug="acme" channelId="c1" store={store} />);

      const row = screen.getByRole('group', { name: 'Voice room' });
      expect(row).toHaveClass('max-desktop-s:flex-1', 'max-desktop-s:items-start');
      expect(row.className).not.toMatch(/justify-/);
      expect(row.firstElementChild).toBe(screen.getByRole('button', { name: 'Leave' }));
    },
  );

  it('shows reconnecting as its own state, without an error or a Join again', () => {
    const { store } = fakeStore(inCall('c1', { status: 'reconnecting' }));
    renderWithIntl(<VoiceRoomControls workspaceSlug="acme" channelId="c1" store={store} />);

    expect(screen.getByRole('status')).toHaveTextContent(
      'Connection lost. Reconnecting, the call will continue by itself…',
    );
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('button', { name: 'Leave' })).toBeInTheDocument();
  });

  it.each([
    ['removed', 'Disconnected: you were removed from this voice room'],
    ['roomClosed', 'Disconnected: the voice room was closed.'],
    ['duplicate', 'Disconnected: you joined this call from another tab or device.'],
    ['dropped', 'Disconnected: the connection was lost and could not be restored.'],
  ] as const)('says why a %s call ended and offers Join again', async (error, text) => {
    const { store, actions } = fakeStore({ error, errorChannelId: 'c1' });
    renderWithIntl(<VoiceRoomControls workspaceSlug="acme" channelId="c1" store={store} />);

    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent(text);
    expect(within(alert).queryByRole('button', { name: 'Try again' })).toBeNull();

    await userEvent.click(within(alert).getByRole('button', { name: 'Join again' }));
    expect(actions.join).toHaveBeenCalledWith('acme', 'c1');
  });

  it("does not show another channel's error", () => {
    const { store } = fakeStore({ error: 'noAccess', errorChannelId: 'c2' });
    renderWithIntl(<VoiceRoomControls workspaceSlug="acme" channelId="c1" store={store} />);

    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('shares the screen and offers Stop sharing while it runs (UL-446)', async () => {
    const { store, actions } = fakeStore(inCall('c1'));
    renderWithIntl(<VoiceRoomControls workspaceSlug="acme" channelId="c1" store={store} />);

    await userEvent.click(screen.getByRole('button', { name: 'Share screen' }));
    expect(actions.toggleScreenShare).toHaveBeenCalledTimes(1);

    act(() => {
      store.setState({ screenPending: true });
    });
    // aria-disabled, not disabled: keyboard focus stays on the button while the picker is open.
    const pending = screen.getByRole('button', { name: 'Share screen' });
    expect(pending).toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(pending);
    expect(actions.toggleScreenShare).toHaveBeenCalledTimes(1);

    act(() => {
      store.setState({ screenPending: false, screenSharing: true });
    });
    await userEvent.click(screen.getByRole('button', { name: 'Stop sharing' }));
    expect(actions.toggleScreenShare).toHaveBeenCalledTimes(2);

    // The browser's own Stop sharing resets the button through the store.
    act(() => {
      store.setState({ screenSharing: false });
    });
    expect(screen.getByRole('button', { name: 'Share screen' })).not.toHaveAttribute(
      'aria-disabled',
    );
    expect(screen.getByRole('status')).not.toHaveTextContent('You are sharing your screen');
  });

  it('announces that the user is presenting', () => {
    const { store } = fakeStore(inCall('c1', { screenSharing: true }));
    renderWithIntl(<VoiceRoomControls workspaceSlug="acme" channelId="c1" store={store} />);

    expect(screen.getByRole('status')).toHaveTextContent(
      'In the voice room. You are sharing your screen',
    );
  });

  it('offers screen sharing only in the call of this channel', () => {
    const { store } = fakeStore(inCall('c2'));
    renderWithIntl(<VoiceRoomControls workspaceSlug="acme" channelId="c1" store={store} />);

    expect(screen.queryByRole('button', { name: 'Share screen' })).toBeNull();
  });

  it('says when the screen could not be shared', () => {
    const { store } = fakeStore(inCall('c1', { error: 'screenFailed', errorChannelId: 'c1' }));
    renderWithIntl(<VoiceRoomControls workspaceSlug="acme" channelId="c1" store={store} />);

    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent(/could not share the screen/i);
    expect(within(alert).queryByRole('button')).toBeNull();
  });
});
