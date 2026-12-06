import { act, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConnectionState } from '@/shared/api';
import { renderWithIntl } from '@/shared/lib/testing';
import { CONNECTING_GRACE_MS, ConnectionBanner } from './connection-banner';

interface Store {
  state: ConnectionState;
  sessionStarting: boolean;
}

const store = vi.hoisted((): Store => ({ state: 'connected', sessionStarting: false }));

vi.mock('@/shared/api', () => ({
  useConnectionStore: <T,>(selector: (s: Store) => T): T => selector({ ...store }),
}));

/** Moves the mocked store like the transport would. */
function set(state: ConnectionState, sessionStarting = false) {
  store.state = state;
  store.sessionStarting = sessionStarting;
}

const banner = () => document.querySelector('[data-slot="alert"]');

describe('ConnectionBanner', () => {
  beforeEach(() => {
    set('connected');
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps an empty status region mounted while connected', () => {
    renderWithIntl(<ConnectionBanner />);

    const status = screen.getByRole('status');
    expect(status).toBeEmptyDOMElement();
    expect(banner()).toBeNull();
  });

  it.each([
    ['syncing', 'info', 'Syncing…', 'Catching up on messages you missed.', 'Синхронизация…'],
    [
      'reconnecting',
      'warning',
      'Reconnecting…',
      'Messages may be delayed while the connection is down.',
      'Переподключение…',
    ],
    [
      'offline',
      'danger',
      'You are offline',
      'Check your network connection. We will keep trying.',
      'Нет связи',
    ],
  ] as const)(
    'announces %s politely with a %s banner',
    (state, palette, enTitle, enDescription, ruTitle) => {
      set(state);
      const { unmount } = renderWithIntl(<ConnectionBanner />);

      const status = screen.getByRole('status');
      expect(banner()).toHaveAttribute('data-palette', palette);
      expect(banner()).not.toHaveAttribute('role');
      expect(status).toContainElement(banner() as HTMLElement);
      expect(status).toHaveTextContent(enTitle);
      expect(status).toHaveTextContent(enDescription);
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      unmount();

      renderWithIntl(<ConnectionBanner />, { locale: 'ru' });
      expect(screen.getByRole('status')).toHaveTextContent(ruTitle);
    },
  );

  it('fills the same status region on a disconnect instead of mounting a new one', () => {
    const { rerender } = renderWithIntl(<ConnectionBanner />);
    const status = screen.getByRole('status');

    set('reconnecting');
    rerender(<ConnectionBanner />);

    expect(screen.getByRole('status')).toBe(status);
    expect(status).toHaveTextContent('Reconnecting…');
  });

  it('empties the status region once the connection is synced', () => {
    set('syncing');
    const { rerender } = renderWithIntl(<ConnectionBanner />);
    const status = screen.getByRole('status');
    expect(status).toHaveTextContent('Syncing…');

    set('connected');
    rerender(<ConnectionBanner />);

    expect(screen.getByRole('status')).toBe(status);
    expect(status).toBeEmptyDOMElement();
  });

  it('shows nothing for a session start that is done within the grace period', () => {
    vi.useFakeTimers();
    set('connecting', true);
    const { rerender } = renderWithIntl(<ConnectionBanner />);
    expect(screen.getByRole('status')).toBeEmptyDOMElement();

    act(() => {
      vi.advanceTimersByTime(CONNECTING_GRACE_MS / 2);
    });
    set('syncing', true);
    rerender(<ConnectionBanner />);
    expect(screen.getByRole('status')).toBeEmptyDOMElement();

    set('connected');
    rerender(<ConnectionBanner />);
    act(() => {
      vi.advanceTimersByTime(CONNECTING_GRACE_MS);
    });
    expect(screen.getByRole('status')).toBeEmptyDOMElement();
  });

  it('shows a session start that outlasts the grace period', () => {
    vi.useFakeTimers();
    set('connecting', true);
    const { rerender } = renderWithIntl(<ConnectionBanner />);

    act(() => {
      vi.advanceTimersByTime(CONNECTING_GRACE_MS);
    });
    expect(banner()).toHaveAttribute('data-palette', 'warning');
    expect(screen.getByRole('status')).toHaveTextContent('Connecting…');

    // The first catch-up of that slow start keeps showing.
    set('syncing', true);
    rerender(<ConnectionBanner />);
    expect(screen.getByRole('status')).toHaveTextContent('Syncing…');
  });

  it('hides the session start syncing for the grace period when it mounts in it', () => {
    vi.useFakeTimers();
    // The shell mounted after the socket's first connect, while its catch-up runs.
    set('syncing', true);
    renderWithIntl(<ConnectionBanner />);
    expect(screen.getByRole('status')).toBeEmptyDOMElement();

    act(() => {
      vi.advanceTimersByTime(CONNECTING_GRACE_MS);
    });
    expect(screen.getByRole('status')).toHaveTextContent('Syncing…');
  });

  it('shows the syncing of a reconnect at once, also when it mounts in it', () => {
    vi.useFakeTimers();
    set('syncing');
    const { unmount } = renderWithIntl(<ConnectionBanner />);
    expect(screen.getByRole('status')).toHaveTextContent('Syncing…');
    unmount();

    set('connected');
    const { rerender } = renderWithIntl(<ConnectionBanner />);
    set('reconnecting');
    rerender(<ConnectionBanner />);
    expect(screen.getByRole('status')).toHaveTextContent('Reconnecting…');
    set('syncing');
    rerender(<ConnectionBanner />);
    expect(screen.getByRole('status')).toHaveTextContent('Syncing…');
  });

  it('starts the grace period over for a new session', () => {
    vi.useFakeTimers();
    set('connecting', true);
    const { rerender } = renderWithIntl(<ConnectionBanner />);
    act(() => {
      vi.advanceTimersByTime(CONNECTING_GRACE_MS);
    });
    expect(screen.getByRole('status')).toHaveTextContent('Connecting…');

    set('offline');
    rerender(<ConnectionBanner />);
    expect(screen.getByRole('status')).toHaveTextContent('You are offline');
    set('connecting', true);
    rerender(<ConnectionBanner />);

    expect(screen.getByRole('status')).toBeEmptyDOMElement();
  });
});
