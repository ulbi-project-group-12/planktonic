import { fireEvent, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderWithApi } from '@/shared/lib/testing';
import { SearchFiltersPanel } from './search-filters-panel';

const push = vi.fn();

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push }),
}));

const AUTHOR = '0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';

describe('SearchFiltersPanel', () => {
  beforeEach(() => {
    push.mockClear();
  });

  it('pushes a URL with the chosen day, keeping the query and the other filters', () => {
    renderWithApi(
      <SearchFiltersPanel workspaceSlug="acme" q="deploy" filters={{ author: AUTHOR }} />,
    );
    fireEvent.change(screen.getByLabelText('From date'), { target: { value: '2026-03-01' } });
    const address = new URL(String(push.mock.calls[0]?.[0]), 'https://x.invalid');
    expect(address.pathname).toBe('/workspaces/acme/search');
    expect(Object.fromEntries(address.searchParams)).toEqual({
      q: 'deploy',
      author: AUTHOR,
      from: '2026-03-01',
    });
  });

  it('leaves the channel filter off until a project is chosen', () => {
    renderWithApi(<SearchFiltersPanel workspaceSlug="acme" q="deploy" filters={{}} />);
    expect(screen.getByRole('button', { name: 'Channel' })).toBeDisabled();
  });

  it('resets every filter but keeps the query', async () => {
    const user = userEvent.setup();
    renderWithApi(
      <SearchFiltersPanel
        workspaceSlug="acme"
        q="deploy"
        filters={{ project: 'WEB', from: '2026-03-01', to: '2026-03-05' }}
      />,
    );
    await user.click(screen.getByRole('button', { name: 'Reset filters' }));
    expect(push).toHaveBeenCalledWith('/workspaces/acme/search?q=deploy');
  });

  it('offers no reset without filters', () => {
    renderWithApi(<SearchFiltersPanel workspaceSlug="acme" q="deploy" filters={{}} />);
    expect(screen.queryByRole('button', { name: 'Reset filters' })).toBeNull();
  });
});
