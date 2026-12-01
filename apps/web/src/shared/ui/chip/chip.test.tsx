import type { ReactElement } from 'react';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { Chip } from './chip';
import { renderWithIntl, type RenderWithIntlOptions } from '@/shared/lib/testing';

// These tests assert the Russian texts; English has its own cases.
const renderRu = (ui: ReactElement, options: RenderWithIntlOptions = {}) =>
  renderWithIntl(ui, { locale: 'ru', ...options });

describe('Chip', () => {
  it('renders a subtle chip with palette classes', () => {
    renderRu(<Chip palette="success">Готово</Chip>);
    const chip = screen.getByText('Готово');
    expect(chip).toHaveAttribute('data-slot', 'chip');
    expect(chip).toHaveAttribute('data-fill', 'subtle');
    expect(chip).toHaveClass('bg-success-subtle', 'text-success');
  });

  it('renders a neutral chip on sunken background', () => {
    renderRu(<Chip fill="neutral">Нужно сделать</Chip>);
    expect(screen.getByText('Нужно сделать')).toHaveClass('bg-sunken', 'text-fg-secondary');
  });

  it('renders a solid chip with on-brand text', () => {
    renderRu(
      <Chip fill="solid" palette="danger">
        Критичный
      </Chip>,
    );
    expect(screen.getByText('Критичный')).toHaveClass('bg-danger-fill', 'text-on-brand');
  });

  it('renders a dot for the subtle fill', () => {
    renderRu(
      <Chip dot palette="warning">
        Средний
      </Chip>,
    );
    expect(screen.getByText('Средний').querySelector('[data-slot="chip-dot"]')).not.toBeNull();
  });

  it('removes the chip via the cross button', async () => {
    const onRemove = vi.fn();
    renderRu(<Chip onRemove={onRemove}>PR открыт</Chip>);
    await userEvent.click(screen.getByRole('button', { name: 'Убрать' }));
    expect(onRemove).toHaveBeenCalledTimes(1);
  });
});
