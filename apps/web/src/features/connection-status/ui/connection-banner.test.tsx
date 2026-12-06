import { act, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConnectionState } from '@/shared/api';
import { renderWithIntl } from '@/shared/lib/testing';
import { CONNECTING_GRACE_MS, ConnectionBanner } from './connection-banner';

const store = vi.hoisted((): { state: ConnectionState } => ({ state: 'connected' }));

vi.mock('@/shared/api', () => ({
  useConnectionStore: <T,>(selector: (s: { state: ConnectionState }) => T): T =>
    selector({ state: store.state }),
}));

const banner = () => document.querySelector('[data-slot="alert"]');

describe('ConnectionBanner', () => {
  beforeEach(() => {
    store.state = 'connected';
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
      store.state = state;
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

    store.state = 'reconnecting';
    rerender(<ConnectionBanner />);

    expect(screen.getByRole('status')).toBe(status);
    expect(status).toHaveTextContent('Reconnecting…');
  });

  it('empties the status region once the connection is synced', () => {
    store.state = 'syncing';
    const { rerender } = renderWithIntl(<ConnectionBanner />);
    const status = screen.getByRole('status');
    expect(status).toHaveTextContent('Syncing…');

    store.state = 'connected';
    rerender(<ConnectionBanner />);

    expect(screen.getByRole('status')).toBe(status);
    expect(status).toBeEmptyDOMElement();
  });

  it('shows nothing for a connect that is done within the grace period', () => {
    vi.useFakeTimers();
    store.state = 'connecting';
    const { rerender } = renderWithIntl(<ConnectionBanner />);
    expect(screen.getByRole('status')).toBeEmptyDOMElement();

    act(() => {
      vi.advanceTimersByTime(CONNECTING_GRACE_MS / 2);
    });
    store.state = 'syncing';
    rerender(<ConnectionBanner />);
    expect(screen.getByRole('status')).toBeEmptyDOMElement();

    store.state = 'connected';
    rerender(<ConnectionBanner />);
    act(() => {
      vi.advanceTimersByTime(CONNECTING_GRACE_MS);
    });
    expect(screen.getByRole('status')).toBeEmptyDOMElement();
  });

  it('shows a connect that outlasts the grace period', () => {
    vi.useFakeTimers();
    store.state = 'connecting';
    const { rerender } = renderWithIntl(<ConnectionBanner />);

    act(() => {
      vi.advanceTimersByTime(CONNECTING_GRACE_MS);
    });
    expect(banner()).toHaveAttribute('data-palette', 'warning');
    expect(screen.getByRole('status')).toHaveTextContent('Connecting…');

    // The first catch-up of that slow start keeps showing.
    store.state = 'syncing';
    rerender(<ConnectionBanner />);
    expect(screen.getByRole('status')).toHaveTextContent('Syncing…');
  });

  it('shows the syncing of a reconnect at once', () => {
    vi.useFakeTimers();
    store.state = 'connecting';
    const { rerender } = renderWithIntl(<ConnectionBanner />);
    store.state = 'connected';
    rerender(<ConnectionBanner />);
    store.state = 'reconnecting';
    rerender(<ConnectionBanner />);
    expect(screen.getByRole('status')).toHaveTextContent('Reconnecting…');

    store.state = 'syncing';
    rerender(<ConnectionBanner />);

    expect(screen.getByRole('status')).toHaveTextContent('Syncing…');
  });

  it('starts the grace period over for a new session', () => {
    vi.useFakeTimers();
    store.state = 'connecting';
    const { rerender } = renderWithIntl(<ConnectionBanner />);
    act(() => {
      vi.advanceTimersByTime(CONNECTING_GRACE_MS);
    });
    expect(screen.getByRole('status')).toHaveTextContent('Connecting…');

    store.state = 'offline';
    rerender(<ConnectionBanner />);
    expect(screen.getByRole('status')).toHaveTextContent('You are offline');
    store.state = 'connecting';
    rerender(<ConnectionBanner />);

    expect(screen.getByRole('status')).toBeEmptyDOMElement();
  });
});
