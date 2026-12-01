import type { ReactElement } from 'react';
import { screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { Spinner, spinnerSizes } from './spinner';
import { renderWithIntl, type RenderWithIntlOptions } from '@/shared/lib/testing';

// These tests assert the Russian texts; English has its own cases.
const renderRu = (ui: ReactElement, options: RenderWithIntlOptions = {}) =>
  renderWithIntl(ui, { locale: 'ru', ...options });

describe('Spinner', () => {
  it('renders with an accessible label', () => {
    renderRu(<Spinner />);
    expect(screen.getByLabelText('Загрузка')).toHaveAttribute('data-slot', 'spinner');
  });

  it('maps each size to a class', () => {
    for (const size of spinnerSizes) {
      const { container, unmount } = renderRu(<Spinner size={size} />);
      expect(container.firstChild).toHaveAttribute('data-size', size);
      unmount();
    }
  });

  it('spins with a 0.8s linear animation', () => {
    renderRu(<Spinner />);
    expect(screen.getByLabelText('Загрузка')).toHaveClass('animate-[spin_0.8s_linear_infinite]');
  });
});
