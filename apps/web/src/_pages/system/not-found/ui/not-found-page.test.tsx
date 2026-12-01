import type { ReactElement } from 'react';
import { screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { NotFoundPage } from './not-found-page';
import { renderWithIntl, type RenderWithIntlOptions } from '@/shared/lib/testing';

// These tests assert the Russian texts; English has its own cases.
const renderRu = (ui: ReactElement, options: RenderWithIntlOptions = {}) =>
  renderWithIntl(ui, { locale: 'ru', ...options });

describe('NotFoundPage', () => {
  it('links back to the landing page', () => {
    renderRu(<NotFoundPage />);
    expect(screen.getByRole('heading', { name: '404' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'На главную' })).toHaveAttribute('href', '/');
  });

  it('speaks English by default', () => {
    renderWithIntl(<NotFoundPage />);
    expect(screen.getByText(/This page doesn’t exist in/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Go to the home page' })).toHaveAttribute('href', '/');
  });
});
