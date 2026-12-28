import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderWithIntl } from '@/shared/lib/testing';
import { AdminNav } from './admin-nav';

let pathname = '/admin';
const push = vi.fn();
vi.mock('next/navigation', () => ({
  usePathname: () => pathname,
  useRouter: () => ({ push }),
}));

beforeEach(() => {
  push.mockClear();
  pathname = '/admin';
});

describe('AdminNav', () => {
  it('lists the sections in order', () => {
    renderWithIntl(<AdminNav />);

    expect(screen.getAllByRole('tab').map((tab) => tab.textContent)).toEqual([
      'Overview',
      'Users',
      'Workspaces',
      'Settings',
      'Journal',
      'AI models',
    ]);
  });

  it.each([
    ['/admin', 'Overview'],
    ['/admin/users', 'Users'],
    ['/admin/users/019a8f00', 'Users'],
    ['/admin/workspaces/019a8f00', 'Workspaces'],
    ['/admin/settings', 'Settings'],
    ['/admin/journal', 'Journal'],
  ])('selects the section of %s', (path, name) => {
    pathname = path;
    renderWithIntl(<AdminNav />);

    expect(screen.getByRole('tab', { selected: true })).toHaveTextContent(name);
  });

  it('opens a section on Enter only, not while the arrows pass over it', async () => {
    renderWithIntl(<AdminNav />);
    const user = userEvent.setup();

    await user.tab();
    await user.keyboard('{ArrowRight}{ArrowRight}');
    expect(screen.getByRole('tab', { name: 'Workspaces' })).toHaveFocus();
    expect(push).not.toHaveBeenCalled();

    await user.keyboard('{Enter}');
    expect(push.mock.calls).toEqual([['/admin/workspaces']]);
  });
});
