import type { ReactElement } from 'react';
import { fireEvent, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ErrorPage } from './error-page';
import { renderWithIntl, type RenderWithIntlOptions } from '@/shared/lib/testing';

// These tests assert the Russian texts; English has its own cases.
const renderRu = (ui: ReactElement, options: RenderWithIntlOptions = {}) =>
  renderWithIntl(ui, { locale: 'ru', ...options });

describe('ErrorPage', () => {
  it('calls reset on retry', () => {
    const reset = vi.fn();
    renderRu(<ErrorPage error={new Error('boom')} reset={reset} />);
    fireEvent.click(screen.getByRole('button', { name: 'Попробовать снова' }));
    expect(reset).toHaveBeenCalledOnce();
  });

  it('shows the digest but never the raw error message', () => {
    renderRu(
      <ErrorPage
        error={Object.assign(new Error('secret internals'), { digest: 'abc' })}
        reset={vi.fn()}
      />,
    );
    expect(screen.getByText(/Код ошибки: abc/)).toBeInTheDocument();
    expect(screen.queryByText(/secret internals/)).not.toBeInTheDocument();
  });

  it('speaks English by default', () => {
    renderWithIntl(
      <ErrorPage error={Object.assign(new Error('boom'), { digest: 'abc' })} reset={vi.fn()} />,
    );
    expect(screen.getByRole('heading', { name: 'Something went wrong' })).toBeInTheDocument();
    expect(screen.getByText(/couldn’t load this page\. Error code: abc/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });
});
