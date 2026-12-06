import { screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConnectionState } from '@/shared/api';
import { renderWithIntl } from '@/shared/lib/testing';
import { ConnectionBanner } from './connection-banner';

const store = vi.hoisted((): { state: ConnectionState } => ({ state: 'connected' }));

vi.mock('@/shared/api', () => ({
  useConnectionStore: <T,>(selector: (s: { state: ConnectionState }) => T): T =>
    selector({ state: store.state }),
}));

describe('ConnectionBanner', () => {
  beforeEach(() => {
    store.state = 'connected';
  });

  it('renders nothing while connected', () => {
    renderWithIntl(<ConnectionBanner />);

    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it.each([
    [
      'connecting',
      'warning',
      'Connecting…',
      'Establishing a realtime connection.',
      'Подключаемся…',
    ],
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
      expect(status).toHaveAttribute('data-palette', palette);
      expect(status).toHaveTextContent(enTitle);
      expect(status).toHaveTextContent(enDescription);
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      unmount();

      renderWithIntl(<ConnectionBanner />, { locale: 'ru' });
      expect(screen.getByRole('status')).toHaveTextContent(ruTitle);
    },
  );

  it('disappears once the connection is synced', () => {
    store.state = 'syncing';
    const { rerender } = renderWithIntl(<ConnectionBanner />);
    expect(screen.getByRole('status')).toHaveTextContent('Syncing…');

    store.state = 'connected';
    rerender(<ConnectionBanner />);

    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });
});
