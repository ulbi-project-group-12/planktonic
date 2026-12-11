import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderWithApi } from '@/shared/lib/testing';
import { HeaderSearchField } from './header-search-field';

const push = vi.fn();
let searchParams = new URLSearchParams();

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push }),
  useSearchParams: () => searchParams,
}));

describe('HeaderSearchField', () => {
  beforeEach(() => {
    push.mockClear();
    searchParams = new URLSearchParams();
  });

  it('opens the results page with the query on Enter', async () => {
    const user = userEvent.setup();
    renderWithApi(<HeaderSearchField workspaceSlug="acme" />);
    await user.type(
      screen.getByRole('searchbox', { name: 'Search messages' }),
      '  деплой & co {Enter}',
    );
    expect(push).toHaveBeenCalledWith(
      `/workspaces/acme/search?${new URLSearchParams({ q: 'деплой & co' }).toString()}`,
    );
  });

  it('does not search for an empty query', async () => {
    const user = userEvent.setup();
    renderWithApi(<HeaderSearchField workspaceSlug="acme" />);
    await user.type(screen.getByRole('searchbox'), '   {Enter}');
    expect(push).not.toHaveBeenCalled();
  });

  it('shows the query of the address', () => {
    searchParams = new URLSearchParams({ q: 'release' });
    renderWithApi(<HeaderSearchField workspaceSlug="acme" />);
    expect(screen.getByRole('searchbox')).toHaveValue('release');
  });
});
