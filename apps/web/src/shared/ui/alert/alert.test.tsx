import type { ReactElement } from 'react';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { Alert } from './alert';
import { renderWithIntl, type RenderWithIntlOptions } from '@/shared/lib/testing';

// These tests assert the Russian texts; English has its own cases.
const renderRu = (ui: ReactElement, options: RenderWithIntlOptions = {}) =>
  renderWithIntl(ui, { locale: 'ru', ...options });

describe('Alert', () => {
  it('renders title with the palette icon', () => {
    renderRu(<Alert palette="danger" title="Не отправлено" />);
    expect(screen.getByRole('alert')).toHaveAttribute('data-palette', 'danger');
    expect(screen.getByText('Не отправлено')).toHaveClass('text-danger');
    expect(document.querySelector('[data-slot="alert"] svg')).not.toBeNull();
  });

  it('can be announced politely as a status instead of an alert', () => {
    renderRu(<Alert role="status" title="Синхронизация…" />);

    expect(screen.getByRole('status')).toHaveTextContent('Синхронизация…');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('has no live-region role when the caller owns the live region', () => {
    renderRu(<Alert role={null} title="Синхронизация…" />);

    expect(document.querySelector('[data-slot="alert"]')).not.toHaveAttribute('role');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('renders description and action', async () => {
    const onClick = vi.fn();
    renderRu(
      <Alert
        title="Не отправлено"
        description="Проверьте соединение с сетью"
        action={{ label: 'Повторить', onClick }}
      />,
    );
    expect(screen.getByText('Проверьте соединение с сетью')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Повторить' }));
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('renders the close button and calls onClose', async () => {
    const onClose = vi.fn();
    renderRu(<Alert title="Задача создана" closable onClose={onClose} />);
    await userEvent.click(screen.getByRole('button', { name: 'Закрыть' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  // WCAG 1.4.11: the shared --*-ring tokens are tuned for surface/app/sunken and drop
  // below 3:1 on the tinted alert fill, so both controls take the palette title color.
  it.each([
    ['success', 'focus-visible:ring-success'],
    ['warning', 'focus-visible:ring-warning-hover'],
    ['danger', 'focus-visible:ring-danger'],
    ['info', 'focus-visible:ring-info-hover'],
  ] as const)(
    'gives the %s close cross and action a palette-colored focus ring',
    (palette, ring) => {
      renderRu(
        <Alert palette={palette} title="Заголовок" action={{ label: 'Действие' }} closable />,
      );
      const close = screen.getByRole('button', { name: 'Закрыть' });
      expect(close).toHaveClass('focus-visible:ring-3', ring);
      expect(close).not.toHaveClass('focus-visible:ring-brand-ring');
      expect(screen.getByRole('button', { name: 'Действие' })).toHaveClass(
        'outline-none',
        'focus-visible:ring-3',
        'focus-visible:ring-current',
      );
    },
  );

  it('keeps a busy action focusable and ignores its clicks', async () => {
    const onClick = vi.fn();
    renderRu(<Alert title="Ошибка" action={{ label: 'Повторить', onClick, busy: true }} />);
    const button = screen.getByRole('button', { name: 'Повторить' });
    await userEvent.click(button);
    expect(onClick).not.toHaveBeenCalled();
    expect(button).toHaveFocus();
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(button).not.toBeDisabled();
  });

  it('renders no close button without closable', () => {
    renderRu(<Alert title="Задача создана" />);
    expect(screen.queryByRole('button', { name: 'Закрыть' })).not.toBeInTheDocument();
  });
});
