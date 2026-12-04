import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GlobalError } from './global-error';

const captureException = vi.hoisted(() => vi.fn());
vi.mock('@sentry/nextjs', () => ({ captureException }));

function setCookie(value: string) {
  document.cookie = `locale=${value}; path=/`;
}

function renderError(digest?: string) {
  // global-error renders its own <html>; jsdom tolerates it inside the test container.
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const error = Object.assign(new Error('boom'), { digest });
  render(<GlobalError error={error} />);
  return error;
}

describe('GlobalError', () => {
  afterEach(() => {
    document.cookie = 'locale=; path=/; max-age=0';
    captureException.mockClear();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('speaks the browser language, English by default, and reloads the page', async () => {
    vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['de-DE']);
    const reload = vi.fn();
    vi.stubGlobal('location', { reload });
    renderError('abc123');

    expect(screen.getByRole('heading', { name: 'Something went wrong' })).toBeInTheDocument();
    expect(screen.getByText(/Error code: abc123/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(reload).toHaveBeenCalledOnce();
  });

  it('follows the switcher cookie', () => {
    vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['en-US']);
    setCookie('ru');
    renderError();

    expect(screen.getByRole('heading', { name: 'Что-то пошло не так' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Обновить' })).toBeInTheDocument();
  });

  it('picks Russian from a Russian browser', () => {
    vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['ru-RU', 'en']);
    renderError();

    expect(screen.getByRole('heading', { name: 'Что-то пошло не так' })).toBeInTheDocument();
  });

  it('reports the error to Sentry', () => {
    vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['en']);
    const error = renderError('abc123');

    expect(captureException).toHaveBeenCalledOnce();
    expect(captureException).toHaveBeenCalledWith(error, { tags: { digest: 'abc123' } });
  });
});
