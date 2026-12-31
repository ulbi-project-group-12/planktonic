import type { ReactElement } from 'react';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { Modal } from './modal';
import { renderWithIntl, type RenderWithIntlOptions } from '@/shared/lib/testing';

// These tests assert the Russian texts; English has its own cases.
const renderRu = (ui: ReactElement, options: RenderWithIntlOptions = {}) =>
  renderWithIntl(ui, { locale: 'ru', ...options });

describe('Modal', () => {
  it('renders nothing when isShown is false', () => {
    renderRu(<Modal isShown={false} title="Заголовок" />);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('shows the modal with the title as its accessible name', () => {
    renderRu(<Modal isShown title="Удалить канал?" />);
    expect(screen.getByRole('dialog')).toHaveAccessibleName('Удалить канал?');
  });

  it('is described by the element it is given', () => {
    renderRu(
      <Modal isShown title="Удалить канал?" descriptionId="why">
        <p id="why">Навсегда.</p>
        <p>Не описание</p>
      </Modal>,
    );
    expect(screen.getByRole('dialog')).toHaveAccessibleDescription('Навсегда.');
  });

  it('renders a visually hidden title when title is not given', () => {
    renderRu(<Modal isShown>Тело модалки</Modal>);
    expect(screen.getByText('Диалог')).toBeInTheDocument();
    expect(screen.getByText('Тело модалки')).toBeInTheDocument();
  });

  it('can center the title for wizard-like flows', () => {
    renderRu(<Modal isShown title="Защитите аккаунт" titleAlign="center" />);
    expect(screen.getByText('Защитите аккаунт')).toHaveClass('text-center');
  });

  it('calls onClose on Escape', async () => {
    const onClose = vi.fn();
    renderRu(<Modal isShown title="Заголовок" onClose={onClose} />);
    await userEvent.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('calls onClose when the overlay is clicked', async () => {
    const onClose = vi.fn();
    renderRu(<Modal isShown title="Заголовок" onClose={onClose} />);
    const overlay = document.querySelector('[data-slot="modal-overlay"]');
    if (!(overlay instanceof HTMLElement)) throw new Error('overlay not found');
    await userEvent.click(overlay);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('calls onClose from the desktop close button', async () => {
    const onClose = vi.fn();
    renderRu(<Modal isShown title="Заголовок" onClose={onClose} />);
    await userEvent.click(screen.getByRole('button', { name: 'Закрыть' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('renders footer actions and stays open after a click (controlled)', async () => {
    const onClick = vi.fn();
    renderRu(
      <Modal
        isShown
        title="Удалить канал?"
        secondaryAction={{ label: 'Отмена' }}
        primaryAction={{ label: 'Удалить', palette: 'danger', onClick }}
      >
        История будет удалена безвозвратно.
      </Modal>,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Удалить' }));
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  it('renders no footer without actions', () => {
    renderRu(<Modal isShown title="Настройки" />);
    expect(document.querySelector('[data-slot="modal-footer"]')).toBeNull();
  });
});
