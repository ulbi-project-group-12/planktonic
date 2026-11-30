import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GlobalError } from './global-error';

function setCookie(value: string) {
  document.cookie = `locale=${value}; path=/`;
}

function renderError(digest?: string) {
  const reset = vi.fn();
  // global-error renders its own <html>; jsdom tolerates it inside the test container.
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  render(<GlobalError error={Object.assign(new Error('boom'), { digest })} reset={reset} />);
  return reset;
}

describe('GlobalError', () => {
  afterEach(() => {
    document.cookie = 'locale=; path=/; max-age=0';
    vi.restoreAllMocks();
  });

  it('speaks the browser language, English by default', async () => {
    vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['de-DE']);
    const reset = renderError('abc123');

    expect(screen.getByRole('heading', { name: 'Something went wrong' })).toBeInTheDocument();
    expect(screen.getByText(/Error code: abc123/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(reset).toHaveBeenCalled();
  });

  it('follows the switcher cookie', () => {
    vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['en-US']);
    setCookie('ru');
    renderError();

    expect(screen.getByRole('heading', { name: 'Что-то пошло не так' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Попробовать снова' })).toBeInTheDocument();
  });

  it('picks Russian from a Russian browser', () => {
    vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['ru-RU', 'en']);
    renderError();

    expect(screen.getByRole('heading', { name: 'Что-то пошло не так' })).toBeInTheDocument();
  });
});
