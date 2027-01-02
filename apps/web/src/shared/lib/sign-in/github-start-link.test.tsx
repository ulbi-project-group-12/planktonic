import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearPendingInvite, savePendingInvite } from '@/shared/config';
import { GithubStartLink } from './github-start-link';

const TOKEN = 'invite-token-0123456789';
const cookie = vi.spyOn(document, 'cookie', 'set');

function link() {
  const anchor = screen.getByRole('link', { name: 'GitHub' });
  // jsdom cannot navigate.
  anchor.addEventListener('click', (event) => {
    event.preventDefault();
  });
  return anchor;
}

describe('GithubStartLink and a kept invitation (UL-962)', () => {
  beforeEach(() => {
    cookie.mockClear();
  });
  afterEach(() => {
    clearPendingInvite();
    vi.unstubAllGlobals();
  });

  it('hands it over in a short cookie of the start route, and only on the click', () => {
    savePendingInvite(TOKEN);
    render(<GithubStartLink href="/api/auth/github?next=%2Finvite">GitHub</GithubStartLink>);
    const anchor = link();
    expect(cookie).not.toHaveBeenCalled();
    expect(anchor).toHaveAttribute('href', '/api/auth/github?next=%2Finvite');

    fireEvent.click(anchor);

    // No Secure on http: a browser would drop the cookie in local development.
    expect(cookie).toHaveBeenCalledExactlyOnceWith(
      `registration_invite=${TOKEN}; Path=/api/auth/github; Max-Age=60; SameSite=Strict`,
    );
  });

  it('marks it Secure on https, and hands it over for a middle click too', () => {
    vi.stubGlobal('location', { protocol: 'https:' });
    savePendingInvite(TOKEN);
    render(<GithubStartLink href="/api/auth/github">GitHub</GithubStartLink>);

    fireEvent(link(), new MouseEvent('auxclick', { bubbles: true, button: 1 }));

    expect(cookie).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/; Secure$/));
  });

  it('sets nothing without an invitation', () => {
    render(<GithubStartLink href="/api/auth/github">GitHub</GithubStartLink>);
    fireEvent.click(link());
    expect(cookie).not.toHaveBeenCalled();
  });
});
