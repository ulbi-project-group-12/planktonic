import type { ReactElement } from 'react';
import { fireEvent, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ErrorPage } from './error-page';
import { renderWithIntl, type RenderWithIntlOptions } from '@/shared/lib/testing';

const captureException = vi.hoisted(() => vi.fn());
vi.mock('@sentry/nextjs', () => ({ captureException }));

// These tests assert the Russian texts; English has its own cases.
const renderRu = (ui: ReactElement, options: RenderWithIntlOptions = {}) =>
  renderWithIntl(ui, { locale: 'ru', ...options });

describe('ErrorPage', () => {
  beforeEach(() => {
    captureException.mockClear();
  });

  it('re-fetches the segment on «Обновить»', () => {
    const retry = vi.fn();
    renderRu(<ErrorPage error={new Error('boom')} retry={retry} />);
    fireEvent.click(screen.getByRole('button', { name: 'Обновить' }));
    expect(retry).toHaveBeenCalledOnce();
  });

  it('shows the digest but never the raw error message', () => {
    renderRu(
      <ErrorPage
        error={Object.assign(new Error('secret internals'), { digest: 'abc' })}
        retry={vi.fn()}
      />,
    );
    expect(screen.getByText(/Код ошибки: abc/)).toBeInTheDocument();
    expect(screen.queryByText(/secret internals/)).not.toBeInTheDocument();
  });

  it('speaks English by default', () => {
    renderWithIntl(
      <ErrorPage error={Object.assign(new Error('boom'), { digest: 'abc' })} retry={vi.fn()} />,
    );
    expect(screen.getByRole('heading', { name: 'Something went wrong' })).toBeInTheDocument();
    expect(screen.getByText(/couldn’t load this page\. Error code: abc/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Refresh' })).toBeInTheDocument();
  });

  it('reports the error to Sentry once, tagged with the digest', () => {
    const error = Object.assign(new Error('boom'), { digest: 'abc' });
    const { rerender } = renderWithIntl(<ErrorPage error={error} retry={vi.fn()} />);
    rerender(<ErrorPage error={error} retry={vi.fn()} />);
    expect(captureException).toHaveBeenCalledOnce();
    expect(captureException).toHaveBeenCalledWith(error, { tags: { digest: 'abc' } });
  });

  it('survives a thrown non-Error value', () => {
    renderWithIntl(<ErrorPage error="plain string" retry={vi.fn()} />);
    expect(screen.getByRole('heading', { name: 'Something went wrong' })).toBeInTheDocument();
    expect(captureException).toHaveBeenCalledWith('plain string', undefined);
  });
});
