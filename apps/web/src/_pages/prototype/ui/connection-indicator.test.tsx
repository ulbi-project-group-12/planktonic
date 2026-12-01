import { screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { ConnectionState } from '@/shared/api';
import { renderWithIntl } from '@/shared/lib/testing';
import { ConnectionIndicator } from './connection-indicator';

const store = vi.hoisted((): { state: ConnectionState } => ({ state: 'connecting' }));

vi.mock('@/shared/api', () => ({
  useConnectionStore: <T,>(selector: (s: { state: ConnectionState }) => T): T =>
    selector({ state: store.state }),
}));

describe('ConnectionIndicator', () => {
  it.each([
    ['connecting', 'warning', 'Connection: connecting…', 'Соединение: подключаемся…'],
    ['connected', 'success', 'Connection: connected', 'Соединение: подключено'],
    ['syncing', 'info', 'Connection: catching up…', 'Соединение: догоняем…'],
    ['offline', 'danger', 'Connection: offline', 'Соединение: нет связи'],
  ] as const)('shows %s as text with a %s dot', (state, variant, en, ru) => {
    store.state = state;
    const { unmount } = renderWithIntl(<ConnectionIndicator />);
    const status = screen.getByRole('status');
    expect(status).toHaveTextContent(en);
    expect(status.querySelector('[data-slot="badge"]')).toHaveAttribute('data-variant', variant);
    unmount();

    renderWithIntl(<ConnectionIndicator />, { locale: 'ru' });
    expect(screen.getByRole('status')).toHaveTextContent(ru);
  });
});
