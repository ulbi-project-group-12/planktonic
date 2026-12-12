import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { AppHostLink } from './app-host-link';

describe('AppHostLink', () => {
  afterEach(() => {
    document.cookie = 'locale=; Max-Age=0; Path=/';
  });

  it('adds a language chosen after the page rendered', () => {
    render(
      <AppHostLink href="https://app.example.com/register" external>
        Sign up
      </AppHostLink>,
    );
    const link = screen.getByRole('link', { name: 'Sign up' });
    expect(link).toHaveAttribute('href', 'https://app.example.com/register');

    document.cookie = 'locale=ru; Path=/';
    fireEvent.mouseDown(link);

    expect(link).toHaveAttribute(
      'href',
      'https://app.example.com/set-locale?locale=ru&returnTo=%2Fregister',
    );
  });

  it('is a plain router link on the same host', () => {
    document.cookie = 'locale=ru; Path=/';
    render(
      <AppHostLink href="/register" external={false}>
        Sign up
      </AppHostLink>,
    );
    const link = screen.getByRole('link', { name: 'Sign up' });

    fireEvent.mouseDown(link);

    expect(link).toHaveAttribute('href', '/register');
  });
});
