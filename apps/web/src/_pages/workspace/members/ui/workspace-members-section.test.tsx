import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, delay, http } from 'msw';
import { describe, expect, it, vi } from 'vitest';
import { server } from '@/shared/api-mocks-node';
import {
  createQueryClient,
  getAuthMeQueryKey,
  type WorkspaceListMembers200Item,
} from '@/shared/api';
import { getWorkspacePresenceQueryKey } from '@/entities/workspace';
import { renderWithApi } from '@/shared/lib/testing';
import { WorkspaceMembersSection } from './workspace-members-section';

const SLUG = 'mem-section';
const { push } = vi.hoisted(() => ({ push: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push }) }));

const member = (userId: string, name: string, role: WorkspaceListMembers200Item['role']) => ({
  userId,
  name,
  role,
});

const roster: WorkspaceListMembers200Item[] = [
  member('019a8f00-0000-7000-8000-000000000001', 'Вера Панова', 'MEMBER'),
  member('019a8f00-0000-7000-8000-000000000002', 'Александр Касиков', 'OWNER'),
  member('019a8f00-0000-7000-8000-000000000003', 'Мария Соколова', 'ADMIN'),
];

function mockMembers(body: WorkspaceListMembers200Item[] | (() => Response)) {
  server.use(
    http.get(`*/api/workspaces/${SLUG}/members`, () =>
      typeof body === 'function' ? body() : HttpResponse.json(body),
    ),
  );
}

const section = () => <WorkspaceMembersSection workspaceSlug={SLUG} />;

describe('WorkspaceMembersSection', () => {
  it('only offers to message other members and opens the returned channel', async () => {
    mockMembers(roster);
    const viewer = roster[1]!;
    const recipient = roster[0]!;
    const channelId = '019a8f00-0000-7000-8000-000000000004';
    const open = vi.fn();
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(getAuthMeQueryKey(), {
      id: viewer.userId,
      name: viewer.name,
      email: 'owner@users.invalid',
      locale: 'ru',
      tz: 'UTC',
    });
    server.use(
      http.post(`*/api/workspaces/${SLUG}/direct-messages`, async ({ request }) => {
        open(await request.json());
        return HttpResponse.json({ channelId });
      }),
    );
    renderWithApi(section(), { locale: 'ru', queryClient });

    await userEvent.click(
      await screen.findByRole('button', { name: `Написать: ${recipient.name}` }),
    );
    expect(
      screen.queryByRole('button', { name: `Написать: ${viewer.name}` }),
    ).not.toBeInTheDocument();
    await waitFor(() => {
      expect(open).toHaveBeenCalledWith({ userId: recipient.userId });
      expect(push).toHaveBeenCalledWith(`/workspaces/${SLUG}/channels/${channelId}`);
    });
  });

  it('lists members owner-first, then by name, with role chips', async () => {
    mockMembers(roster);
    renderWithApi(section(), { locale: 'ru' });

    expect(await screen.findByText('Александр Касиков')).toBeVisible();
    const names = screen
      .getAllByRole('row')
      .slice(1)
      .map((row) => row.textContent);
    expect(names[0]).toContain('Александр Касиков');
    expect(names[0]).toContain('Владелец');
    expect(names[1]).toContain('Вера Панова');
    expect(names[1]).toContain('Участник');
    expect(names[2]).toContain('Мария Соколова');
    expect(names[2]).toContain('Админ');
    expect(screen.getByText('3')).toBeVisible();
  });

  it('shows who is online from the presence snapshot', async () => {
    mockMembers(roster);
    server.use(
      http.get(`*/api/workspaces/${SLUG}/presence`, () =>
        HttpResponse.json({ onlineUserIds: [roster[2]!.userId] }),
      ),
    );
    renderWithApi(section(), { locale: 'ru' });

    const row = (name: string) =>
      screen.getAllByRole('row').find((candidate) => candidate.textContent.includes(name));
    const dot = (name: string) => row(name)?.querySelector('[data-slot="avatar-presence"]');
    await waitFor(() => {
      expect(dot('Мария Соколова')).toHaveAttribute('title', 'В сети');
    });
    expect(dot('Вера Панова')).toHaveAttribute('title', 'Не в сети');
  });

  it('shows no dot while presence cannot be loaded', async () => {
    mockMembers(roster);
    server.use(
      http.get(`*/api/workspaces/${SLUG}/presence`, () =>
        HttpResponse.json({ statusCode: 503, message: 'Unavailable' }, { status: 503 }),
      ),
    );
    const queryClient = createQueryClient({ retry: false });
    renderWithApi(section(), { locale: 'ru', queryClient });

    expect(await screen.findByText('Мария Соколова')).toBeVisible();
    // The snapshot request starts only once the roster is shown: wait for its 503 to land.
    await waitFor(() => {
      expect(queryClient.getQueryState(getWorkspacePresenceQueryKey(SLUG))?.status).toBe('error');
    });
    expect(document.querySelector('[data-slot="avatar-presence"]')).toBeNull();
  });

  it('shows a skeleton while the roster loads', async () => {
    server.use(
      http.get(`*/api/workspaces/${SLUG}/members`, async () => {
        await delay('infinite');
        return HttpResponse.json([]);
      }),
    );
    renderWithApi(section(), { locale: 'ru' });

    expect(await screen.findByRole('status')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveAccessibleName('Загрузка участников');
  });

  it('shows the load error and refetches on retry', async () => {
    let calls = 0;
    server.use(
      http.get(`*/api/workspaces/${SLUG}/members`, () => {
        calls += 1;
        return calls === 1
          ? HttpResponse.json({ statusCode: 500, message: 'Boom' }, { status: 500 })
          : HttpResponse.json(roster);
      }),
    );
    renderWithApi(section(), { locale: 'ru' });

    expect(await screen.findByText('Не удалось загрузить участников')).toBeVisible();
    await userEvent.click(screen.getByRole('button', { name: 'Повторить' }));

    expect(await screen.findByText('Александр Касиков')).toBeVisible();
    expect(calls).toBe(2);
  });

  it('shows the no-rights state on a 403 or 404 answer', async () => {
    server.use(
      http.get(`*/api/workspaces/${SLUG}/members`, () =>
        HttpResponse.json({ statusCode: 403, message: 'Forbidden' }, { status: 403 }),
      ),
    );
    renderWithApi(section(), { locale: 'ru' });

    expect(await screen.findByText('Нет доступа к участникам')).toBeVisible();
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
  });

  it('shows the empty state for a roster of none', async () => {
    mockMembers([]);
    renderWithApi(section(), { locale: 'ru' });

    expect(await screen.findByText('Пока нет участников')).toBeVisible();
  });
});

function mockViewerRole(role: 'OWNER' | 'ADMIN' | 'MEMBER') {
  server.use(
    http.get(`*/api/workspaces/${SLUG}`, () =>
      HttpResponse.json({
        id: '019a8f00-0000-7000-8000-000000000010',
        name: 'Alpha Team',
        slug: SLUG,
        role,
        canCreateProject: true,
      }),
    ),
  );
}

function mockRoleChange(members: WorkspaceListMembers200Item[]) {
  server.use(
    http.get(`*/api/workspaces/${SLUG}/members`, () => HttpResponse.json(members)),
    http.patch(`*/api/workspaces/${SLUG}/members/:userId/role`, async ({ params, request }) => {
      const { role } = (await request.json()) as { role: (typeof members)[number]['role'] };
      const target = members.find((item) => item.userId === params.userId);
      if (!target) {
        return HttpResponse.json(
          { statusCode: 404, message: 'Workspace member not found' },
          { status: 404 },
        );
      }
      target.role = role;
      return HttpResponse.json(target);
    }),
  );
}

describe('WorkspaceMembersSection — role change', () => {
  it('lets the owner switch a member between ADMIN and MEMBER and updates the row', async () => {
    // Deep copy: the PATCH handler mutates the rows — shared refs would leak into `roster`.
    const members = roster.map((item) => ({ ...item }));
    mockViewerRole('OWNER');
    mockRoleChange(members);
    renderWithApi(section(), { locale: 'ru' });

    // The owner row stays read-only; the two other rows get dropdowns.
    // The roster and the viewer role arrive in separate requests: wait for the button itself.
    expect(
      await screen.findByRole('button', { name: 'Роль: Админ, Мария Соколова' }),
    ).toBeVisible();
    expect(screen.getByRole('button', { name: 'Роль: Участник, Вера Панова' })).toBeVisible();
    expect(screen.queryByRole('button', { name: /^Роль: Владелец/ })).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Роль: Админ, Мария Соколова' }));
    // The current role is announced, not only drawn with a check mark.
    expect(await screen.findByRole('menuitem', { name: 'Админ, текущая роль' })).toBeVisible();
    await userEvent.click(screen.getByRole('menuitem', { name: 'Участник' }));

    // After the PATCH the list is invalidated and refetched — the row shows the new role.
    expect(
      await screen.findByRole('button', { name: 'Роль: Участник, Мария Соколова' }),
    ).toBeVisible();
    expect(screen.queryByRole('button', { name: /^Роль: Админ/ })).not.toBeInTheDocument();
  });

  it('keeps every row read-only for a member viewer', async () => {
    mockViewerRole('MEMBER');
    mockMembers(roster);
    renderWithApi(section(), { locale: 'ru' });

    expect(await screen.findByText('Мария Соколова')).toBeVisible();
    expect(screen.queryByRole('button', { name: /^Роль:/ })).not.toBeInTheDocument();
    expect(screen.getByRole('cell', { name: 'Админ' })).toBeVisible();
    expect(screen.getByRole('cell', { name: 'Участник' })).toBeVisible();
    expect(screen.getByRole('cell', { name: 'Владелец' })).toBeVisible();
  });

  it('keeps the previous role and reports the error when the change fails', async () => {
    mockViewerRole('OWNER');
    mockMembers(roster);
    server.use(
      http.patch(`*/api/workspaces/${SLUG}/members/:userId/role`, () =>
        HttpResponse.json({ statusCode: 500, message: 'Boom' }, { status: 500 }),
      ),
    );
    renderWithApi(section(), { locale: 'ru' });

    await userEvent.click(
      await screen.findByRole('button', { name: 'Роль: Админ, Мария Соколова' }),
    );
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Участник' }));

    expect(await screen.findByText('Не удалось изменить роль')).toBeVisible();
    // The row keeps the former role — no optimistic flip on failure.
    expect(screen.getByRole('button', { name: 'Роль: Админ, Мария Соколова' })).toBeEnabled();
  });

  it('refetches the roster after a 409 and shows the role the server holds', async () => {
    // Another tab demoted Мария first: the server row is MEMBER, the screen still says ADMIN.
    const members = roster.map((item) => ({ ...item }));
    let listCalls = 0;
    mockViewerRole('OWNER');
    server.use(
      http.get(`*/api/workspaces/${SLUG}/members`, () => {
        listCalls += 1;
        return HttpResponse.json(members);
      }),
      http.patch(`*/api/workspaces/${SLUG}/members/:userId/role`, () => {
        const maria = members.find((item) => item.name === 'Мария Соколова');
        if (maria) maria.role = 'MEMBER';
        return HttpResponse.json(
          { statusCode: 409, message: 'Workspace member changed concurrently' },
          { status: 409 },
        );
      }),
    );
    renderWithApi(section(), { locale: 'ru' });

    await userEvent.click(
      await screen.findByRole('button', { name: 'Роль: Админ, Мария Соколова' }),
    );
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Участник' }));

    expect(
      await screen.findByText('Роль этого участника только что изменили. Список обновлён.'),
    ).toBeVisible();
    expect(await screen.findAllByRole('button', { name: /^Роль: Участник/ })).toHaveLength(2);
    expect(screen.queryByRole('button', { name: /^Роль: Админ/ })).not.toBeInTheDocument();
    expect(listCalls).toBe(2);
  });

  it('refetches the viewer role after a 403 and drops the dropdowns once it is gone', async () => {
    // The viewer lost OWNER elsewhere: the server refuses, and the next workspace read says ADMIN.
    let viewerRole: 'OWNER' | 'ADMIN' = 'OWNER';
    server.use(
      http.get(`*/api/workspaces/${SLUG}`, () =>
        HttpResponse.json({
          id: '019a8f00-0000-7000-8000-000000000010',
          name: 'Alpha Team',
          slug: SLUG,
          role: viewerRole,
          canCreateProject: true,
        }),
      ),
      http.patch(`*/api/workspaces/${SLUG}/members/:userId/role`, () => {
        viewerRole = 'ADMIN';
        return HttpResponse.json(
          { statusCode: 403, message: 'Role change forbidden' },
          { status: 403 },
        );
      }),
    );
    mockMembers(roster);
    renderWithApi(section(), { locale: 'ru' });

    await userEvent.click(
      await screen.findByRole('button', { name: 'Роль: Админ, Мария Соколова' }),
    );
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Участник' }));

    await waitFor(() => {
      expect(screen.queryByRole('button', { name: /^Роль:/ })).not.toBeInTheDocument();
    });
    expect(screen.getByRole('cell', { name: 'Админ' })).toBeVisible();
  });

  it('explains a 403 instead of a generic server error', async () => {
    mockViewerRole('OWNER');
    mockMembers(roster);
    server.use(
      http.patch(`*/api/workspaces/${SLUG}/members/:userId/role`, () =>
        HttpResponse.json({ statusCode: 403, message: 'Role change forbidden' }, { status: 403 }),
      ),
    );
    renderWithApi(section(), { locale: 'ru' });

    await userEvent.click(
      await screen.findByRole('button', { name: 'Роль: Админ, Мария Соколова' }),
    );
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Участник' }));

    expect(
      await screen.findByText(
        'Нет прав на это изменение, или роль участника уже другая. Список обновлён.',
      ),
    ).toBeVisible();
  });
});

describe('WorkspaceMembersSection — in English', () => {
  it('names the roster, its columns and the roles in English', async () => {
    mockViewerRole('MEMBER');
    mockMembers(roster);
    renderWithApi(section());

    expect(await screen.findByText('Мария Соколова')).toBeVisible();
    expect(screen.getByRole('heading', { name: 'Members' })).toBeVisible();
    expect(screen.getByRole('table', { name: 'Workspace members' })).toBeVisible();
    expect(screen.getByRole('columnheader', { name: 'Role' })).toBeVisible();
    expect(screen.getByRole('cell', { name: 'Owner' })).toBeVisible();
    expect(screen.getByRole('cell', { name: 'Admin' })).toBeVisible();
    expect(screen.getByRole('cell', { name: 'Member' })).toBeVisible();
  });

  it('offers the role menu and explains a 409 in English', async () => {
    mockViewerRole('OWNER');
    mockMembers(roster);
    server.use(
      http.patch(`*/api/workspaces/${SLUG}/members/:userId/role`, () =>
        HttpResponse.json({ statusCode: 409, message: 'Member changed' }, { status: 409 }),
      ),
    );
    renderWithApi(section());

    await userEvent.click(
      await screen.findByRole('button', { name: 'Role: Admin, Мария Соколова' }),
    );
    expect(await screen.findByRole('menuitem', { name: 'Admin, current role' })).toBeVisible();
    expect(screen.getByRole('menuitem', { name: 'Owner — transferred separately' })).toBeVisible();
    await userEvent.click(screen.getByRole('menuitem', { name: 'Member' }));

    expect(await screen.findByText('Couldn’t change the role')).toBeVisible();
    expect(
      screen.getByText('Someone has just changed this member’s role. The list has been refreshed.'),
    ).toBeVisible();
  });

  it('sorts names in the collation of the interface language', async () => {
    mockMembers([
      member('019a8f00-0000-7000-8000-000000000021', 'Борис', 'MEMBER'),
      member('019a8f00-0000-7000-8000-000000000022', 'Anna', 'MEMBER'),
    ]);
    const firstName = async () => {
      await screen.findByText('Anna');
      return screen.getAllByRole('row')[1]?.textContent;
    };

    const en = renderWithApi(section());
    expect(await firstName()).toContain('Anna');
    en.unmount();

    renderWithApi(section(), { locale: 'ru' });
    expect(await firstName()).toContain('Борис');
  });
});
