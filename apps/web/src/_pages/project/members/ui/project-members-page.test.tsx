import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { delay, HttpResponse, http } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getProjectGetByKeyQueryKey,
  getProjectListMembersQueryKey,
  hasApiStatus,
  keepRefusedDataOut,
  sessionStore,
  type ProjectGetByKey200,
} from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import { routes } from '@/shared/config';
import { renderWithApi } from '@/shared/lib/testing';
import { ProjectMembersPage } from './project-members-page';
import { ProjectMembersSection } from './project-members-section';

const { notFoundMock, routerReplaceMock } = vi.hoisted(() => ({
  notFoundMock: vi.fn(() => {
    throw new Error('NEXT_NOT_FOUND');
  }),
  routerReplaceMock: vi.fn(),
}));

vi.mock('next/navigation', () => ({
  notFound: () => notFoundMock(),
  useRouter: () => ({ replace: routerReplaceMock, push: vi.fn() }),
}));

const SLUG = 'members-team';
const KEY = 'WEB';
const ME_ID = '019a8f00-0000-7000-8000-00000000000a';
const BOB_ID = '019a8f00-0000-7000-8000-00000000000b';
const CAROL_ID = '019a8f00-0000-7000-8000-00000000000c';
const PROJECT_URL = `*/api/workspaces/${SLUG}/projects/${KEY}`;
const MEMBERS_URL = `${PROJECT_URL}/members`;
const CANDIDATES_URL = `${PROJECT_URL}/member-candidates`;

const bob = { userId: BOB_ID, name: 'Bob Member', avatarUrl: null, role: 'MEMBER' as const };
const ada = { userId: ME_ID, name: 'Ada Admin', avatarUrl: null, role: 'ADMIN' as const };
const carol = { userId: CAROL_ID, name: 'Carol New', avatarUrl: null, role: 'MEMBER' as const };

function projectFixture(overrides: Partial<ProjectGetByKey200> = {}): ProjectGetByKey200 {
  return {
    id: 'p1',
    name: 'Web app',
    key: KEY,
    description: '',
    canCreateChannel: true,
    canEditProject: true,
    memberRole: 'ADMIN',
    canManageMembers: true,
    canReadTasks: true,
    canLeaveProject: true,
    ...overrides,
  };
}

function mockProject(
  overrides: Partial<ProjectGetByKey200> = {},
  members = [{ ...ada }, { ...bob }],
  candidates = [{ userId: CAROL_ID, name: 'Carol New', avatarUrl: null }],
) {
  const state = {
    project: projectFixture(overrides),
    members: members.map((member) => ({ ...member })),
    candidates,
  };
  server.use(
    http.get(PROJECT_URL, () => HttpResponse.json(state.project)),
    http.get(MEMBERS_URL, () => HttpResponse.json(state.members)),
    http.get(CANDIDATES_URL, () => HttpResponse.json(state.candidates)),
  );
  return state;
}

beforeEach(() => {
  notFoundMock.mockClear();
  routerReplaceMock.mockReset();
  sessionStore.setState({ accessToken: undefined });
  window.history.replaceState(null, '', `/workspaces/${SLUG}/projects/${KEY}/members`);
  server.use(
    http.get('*/api/auth/me', () =>
      HttpResponse.json({ id: ME_ID, name: 'Ada Admin', email: 'ada@example.com' }),
    ),
  );
});

afterEach(() => {
  window.history.replaceState(null, '', '/');
});

describe('ProjectMembersPage', () => {
  it('calls notFound for an invalid project key and renders the section for a valid one', async () => {
    await expect(
      ProjectMembersPage({ params: Promise.resolve({ workspaceSlug: SLUG, projectKey: 'web' }) }),
    ).rejects.toThrow('NEXT_NOT_FOUND');
    expect(notFoundMock).toHaveBeenCalledTimes(1);

    const ui = await ProjectMembersPage({
      params: Promise.resolve({ workspaceSlug: SLUG, projectKey: KEY }),
    });
    expect(ui.type).toBe(ProjectMembersSection);
  });

  it('renders member names, roles, initials avatar fallback and back link', async () => {
    mockProject();
    renderWithApi(<ProjectMembersSection workspaceSlug={SLUG} projectKey={KEY} />);
    expect(await screen.findByRole('heading', { name: 'Project members' })).toBeInTheDocument();
    expect(screen.getByText('Ada Admin')).toBeInTheDocument();
    expect(screen.getByText('Bob Member')).toBeInTheDocument();
    expect(screen.getByText('AA')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Back to project' })).toHaveAttribute(
      'href',
      `/workspaces/${SLUG}/projects/${KEY}`,
    );
  });

  it('shows a loading skeleton while project and members load', () => {
    server.use(
      http.get(PROJECT_URL, async () => {
        await delay('infinite');
        return HttpResponse.json({});
      }),
    );
    renderWithApi(<ProjectMembersSection workspaceSlug={SLUG} projectKey={KEY} />);
    expect(screen.getByRole('status', { name: 'Loading project members' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add' })).not.toBeInTheDocument();
  });

  it('shows the empty state when the roster is empty', async () => {
    mockProject({}, []);
    renderWithApi(<ProjectMembersSection workspaceSlug={SLUG} projectKey={KEY} />);
    expect(await screen.findByText('No members yet')).toBeInTheDocument();
  });

  it.each([403, 404])('shows the no-access state on %i', async (status) => {
    server.use(
      http.get(PROJECT_URL, () => HttpResponse.json(projectFixture())),
      http.get(MEMBERS_URL, () =>
        HttpResponse.json({ statusCode: status, message: 'denied' }, { status }),
      ),
    );
    renderWithApi(<ProjectMembersSection workspaceSlug={SLUG} projectKey={KEY} />);
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('No access to project members');
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
  });

  it('shows a load error and retries successfully on explicit retry', async () => {
    mockProject();
    let fail = true;
    server.use(
      http.get(MEMBERS_URL, () =>
        fail
          ? HttpResponse.json({ statusCode: 500, message: 'boom' }, { status: 500 })
          : HttpResponse.json([ada, bob]),
      ),
    );
    const user = userEvent.setup();
    renderWithApi(<ProjectMembersSection workspaceSlug={SLUG} projectKey={KEY} />);

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Couldn’t load project members');
    fail = false;
    await user.click(within(alert).getByRole('button', { name: 'Retry' }));

    expect(await screen.findByText('Bob Member')).toBeInTheDocument();
  });
});

describe('ProjectMembersSection permissions', () => {
  it('canManageMembers=false renders read-only roles without admin controls, keeps leave', async () => {
    mockProject({ canManageMembers: false, canLeaveProject: true });
    renderWithApi(<ProjectMembersSection workspaceSlug={SLUG} projectKey={KEY} />);

    expect(await screen.findByText('Bob Member')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Role:/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Actions:/ })).not.toBeInTheDocument();
    expect(screen.getByText('Admin', { selector: '[data-slot="chip"]' })).toBeInTheDocument();
    expect(screen.getByText('Member', { selector: '[data-slot="chip"]' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Leave project' })).toBeInTheDocument();
  });

  it('WS admin without membership (memberRole=null, canManageMembers=true, canLeaveProject=false) gets admin controls only', async () => {
    mockProject({
      memberRole: null,
      canManageMembers: true,
      canLeaveProject: false,
      canReadTasks: false,
    });
    renderWithApi(<ProjectMembersSection workspaceSlug={SLUG} projectKey={KEY} />);

    expect(await screen.findByRole('button', { name: 'Add' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Role: Member, Bob Member' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Leave project' })).not.toBeInTheDocument();
  });

  it('offers no Remove on the own row (only page-level leave)', async () => {
    mockProject({ canManageMembers: true, canLeaveProject: true });
    renderWithApi(<ProjectMembersSection workspaceSlug={SLUG} projectKey={KEY} />);
    await screen.findByText('Bob Member');

    await waitFor(() => {
      expect(screen.queryByRole('button', { name: 'Actions: Ada Admin' })).not.toBeInTheDocument();
    });
    expect(screen.getByRole('button', { name: 'Actions: Bob Member' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Leave project' })).toBeInTheDocument();
  });
});

describe('ProjectMembersSection add dialog', () => {
  it('loads candidates only on open, searches, adds by userId, closes and refreshes', async () => {
    const state = mockProject();
    let candidateRequests = 0;
    server.use(
      http.get(CANDIDATES_URL, async () => {
        candidateRequests += 1;
        await delay(30);
        return HttpResponse.json(state.candidates);
      }),
    );
    const posted: unknown[] = [];
    server.use(
      http.post(MEMBERS_URL, async ({ request }) => {
        posted.push(await request.json());
        state.members = [...state.members, carol];
        state.candidates = [];
        return HttpResponse.json(carol, { status: 201 });
      }),
    );

    const user = userEvent.setup();
    renderWithApi(<ProjectMembersSection workspaceSlug={SLUG} projectKey={KEY} />);
    const addTrigger = await screen.findByRole('button', { name: 'Add' });
    expect(candidateRequests).toBe(0);

    await user.click(addTrigger);
    const dialog = screen.getByRole('dialog', { name: 'Add member to project' });
    expect(await within(dialog).findByRole('status', { name: 'Loading candidates' })).toBeVisible();
    expect(candidateRequests).toBeGreaterThanOrEqual(1);

    await user.click(await within(dialog).findByRole('button', { name: 'Workspace member' }));
    await user.type(await screen.findByRole('textbox', { name: 'Search the list' }), 'Carol');
    await user.click(await screen.findByRole('option', { name: 'Carol New' }));

    await user.click(within(dialog).getByRole('button', { name: 'Add' }));

    await waitFor(() => {
      expect(posted).toEqual([{ userId: CAROL_ID }]);
    });
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(await screen.findByText('Carol New')).toBeInTheDocument();
  });

  it('shows the all-added hint with Add disabled for empty candidates, and retries candidate errors', async () => {
    mockProject({}, [ada, bob], []);
    let fail = true;
    server.use(
      http.get(CANDIDATES_URL, () =>
        fail
          ? HttpResponse.json({ statusCode: 500, message: 'boom' }, { status: 500 })
          : HttpResponse.json([]),
      ),
    );
    const user = userEvent.setup();
    renderWithApi(<ProjectMembersSection workspaceSlug={SLUG} projectKey={KEY} />);

    await user.click(await screen.findByRole('button', { name: 'Add' }));
    const dialog = screen.getByRole('dialog');
    expect(await within(dialog).findByText('Couldn’t load candidates')).toBeInTheDocument();

    fail = false;
    await user.click(within(dialog).getByRole('button', { name: 'Retry' }));

    expect(
      await within(dialog).findByText('All active workspace members are already in the project'),
    ).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Add' })).toBeDisabled();
  });

  it('keeps the dialog open on 409 with localized text, refreshes lists and does not auto-retry', async () => {
    const state = mockProject();
    let postCount = 0;
    server.use(
      http.post(MEMBERS_URL, () => {
        postCount += 1;
        state.members = [...state.members, carol];
        state.candidates = [];
        return HttpResponse.json(
          {
            statusCode: 409,
            code: 'project.already_member',
            message: 'Already a member',
            error: 'Conflict',
          },
          { status: 409 },
        );
      }),
    );
    const user = userEvent.setup();
    renderWithApi(<ProjectMembersSection workspaceSlug={SLUG} projectKey={KEY} />);

    await user.click(await screen.findByRole('button', { name: 'Add' }));
    const dialog = screen.getByRole('dialog');
    await user.click(await within(dialog).findByRole('button', { name: 'Workspace member' }));
    await user.click(await screen.findByRole('option', { name: 'Carol New' }));
    await user.click(within(dialog).getByRole('button', { name: 'Add' }));

    expect(await within(dialog).findByText('This user is already a project member.')).toBeVisible();
    // Refetch dropped Carol from candidates, but the 409 explanation stays visible.
    expect(
      await within(dialog).findByText('All active workspace members are already in the project'),
    ).toBeInTheDocument();
    expect(postCount).toBe(1);
    await waitFor(() => {
      expect(screen.getAllByText('Carol New').length).toBeGreaterThan(0);
    });
  });

  it('retries a network failure explicitly with the same candidate', async () => {
    mockProject();
    const posted: unknown[] = [];
    let fail = true;
    server.use(
      http.post(MEMBERS_URL, async ({ request }) => {
        posted.push(await request.json());
        if (fail) return HttpResponse.error();
        return HttpResponse.json(carol, { status: 201 });
      }),
    );
    const user = userEvent.setup();
    renderWithApi(<ProjectMembersSection workspaceSlug={SLUG} projectKey={KEY} />);

    await user.click(await screen.findByRole('button', { name: 'Add' }));
    const dialog = screen.getByRole('dialog');
    await user.click(await within(dialog).findByRole('button', { name: 'Workspace member' }));
    await user.click(await screen.findByRole('option', { name: 'Carol New' }));
    await user.click(within(dialog).getByRole('button', { name: 'Add' }));

    expect(
      await within(dialog).findByText('Check your internet connection and try again.'),
    ).toBeInTheDocument();
    expect(screen.getByRole('dialog')).toBeInTheDocument();

    fail = false;
    await user.click(within(dialog).getByRole('button', { name: 'Add' }));
    await waitFor(() => {
      expect(posted).toHaveLength(2);
    });
    expect(posted[1]).toEqual({ userId: CAROL_ID });
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });
});

describe('ProjectMembersSection role, remove and leave', () => {
  it('changes ADMIN/MEMBER via menu and never flips optimistically on failure', async () => {
    const state = mockProject();
    let fail = false;
    const bodies: unknown[] = [];
    server.use(
      http.patch(`${MEMBERS_URL}/:userId/role`, async ({ params, request }) => {
        bodies.push(await request.json());
        if (fail) {
          return HttpResponse.json(
            { statusCode: 403, code: 'project.member_role_change_forbidden', message: 'No' },
            { status: 403 },
          );
        }
        state.members = state.members.map((m) =>
          m.userId === params.userId ? { ...m, role: 'ADMIN' } : m,
        );
        return HttpResponse.json({ ok: true });
      }),
    );
    const user = userEvent.setup();
    renderWithApi(<ProjectMembersSection workspaceSlug={SLUG} projectKey={KEY} />);

    await user.click(await screen.findByRole('button', { name: 'Role: Member, Bob Member' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Admin' }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Role: Admin, Bob Member' })).toBeInTheDocument(),
    );
    expect(bodies[0]).toEqual({ role: 'ADMIN' });

    // The second change fails: the row must return to the server's ADMIN, not stay MEMBER.
    // The message lands in a block that was there before, so the table does not move.
    const slot = screen.getByRole('alert');
    expect(slot).toBeEmptyDOMElement();
    expect(slot).toHaveClass('min-h-15', 'desktop-s:min-h-10');
    fail = true;
    await user.click(screen.getByRole('button', { name: 'Role: Admin, Bob Member' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Member' }));

    await waitFor(() => expect(slot).toHaveTextContent('Couldn’t change the role'));
    expect(screen.getByRole('alert')).toBe(slot);
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Role: Admin, Bob Member' })).toBeInTheDocument();
    });
  });

  it('keeps the focus on the role button while the change is under way', async () => {
    mockProject();
    server.use(
      http.patch(`${MEMBERS_URL}/:userId/role`, async () => {
        await delay('infinite');
        return HttpResponse.json({ ok: true });
      }),
    );
    const user = userEvent.setup();
    renderWithApi(<ProjectMembersSection workspaceSlug={SLUG} projectKey={KEY} />);

    const trigger = await screen.findByRole('button', { name: 'Role: Member, Bob Member' });
    await user.click(trigger);
    await user.click(await screen.findByRole('menuitem', { name: 'Admin' }));

    await waitFor(() => expect(trigger).toHaveAttribute('aria-disabled', 'true'));
    await waitFor(() => expect(trigger).toHaveFocus());
  });

  it('removes only after confirmation, supports cancel, error retry and focus return', async () => {
    const state = mockProject();
    const deleted: string[] = [];
    let fail = false;
    server.use(
      http.delete(`${MEMBERS_URL}/:userId`, ({ params }) => {
        if (fail) {
          return HttpResponse.json(
            { statusCode: 403, code: 'project.member_remove_forbidden', message: 'No' },
            { status: 403 },
          );
        }
        deleted.push(String(params.userId));
        state.members = state.members.filter((m) => m.userId !== params.userId);
        return new HttpResponse(null, { status: 204 });
      }),
    );
    const user = userEvent.setup();
    renderWithApi(<ProjectMembersSection workspaceSlug={SLUG} projectKey={KEY} />);
    const rowTrigger = await screen.findByRole('button', { name: 'Actions: Bob Member' });

    await user.click(rowTrigger);
    await user.click(await screen.findByRole('menuitem', { name: 'Remove' }));
    let dialog = screen.getByRole('dialog', { name: 'Remove from project?' });
    expect(dialog).toHaveTextContent('Bob Member');
    expect(dialog).toHaveTextContent(
      'their tasks in it will have no assignee. They can be added back later',
    );
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(deleted).toEqual([]);
    await waitFor(() => expect(rowTrigger).toHaveFocus());

    await user.click(rowTrigger);
    await user.click(await screen.findByRole('menuitem', { name: 'Remove' }));
    fail = true;
    dialog = screen.getByRole('dialog', { name: 'Remove from project?' });
    await user.click(within(dialog).getByRole('button', { name: 'Remove' }));
    expect(await within(dialog).findByRole('alert')).toBeInTheDocument();
    expect(within(dialog).getByRole('alert').parentElement).toHaveClass('min-h-48');

    fail = false;
    await user.click(within(dialog).getByRole('button', { name: 'Remove' }));
    await waitFor(() => {
      expect(deleted).toEqual([BOB_ID]);
    });
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    await waitFor(() => expect(screen.queryByText('Bob Member')).not.toBeInTheDocument());
  });

  it('marks a blocked member, who can only be removed (UL-1106)', async () => {
    const state = mockProject();
    const list = [ada, { ...bob, blocked: true as const }];
    const deleted: string[] = [];
    server.use(
      http.get(MEMBERS_URL, ({ request }) =>
        HttpResponse.json(
          new URL(request.url).searchParams.get('includeBlocked') === 'true'
            ? list.filter(({ userId }) => !deleted.includes(userId))
            : state.members,
        ),
      ),
      http.delete(`${MEMBERS_URL}/:userId`, ({ params }) => {
        deleted.push(String(params.userId));
        return new HttpResponse(null, { status: 204 });
      }),
    );
    const user = userEvent.setup();
    renderWithApi(<ProjectMembersSection workspaceSlug={SLUG} projectKey={KEY} />);

    expect(await screen.findByText('Blocked')).toBeVisible();
    expect(screen.getAllByText('Blocked')).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Role: Admin, Ada Admin' })).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'Role: Member, Bob Member' }),
    ).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Actions: Bob Member' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Remove' }));
    const dialog = screen.getByRole('dialog', { name: 'Remove from project?' });
    expect(dialog).toHaveTextContent('their tasks in it will have no assignee');
    expect(dialog).toHaveTextContent('only after their account is unblocked');
    await user.click(within(dialog).getByRole('button', { name: 'Remove' }));

    await waitFor(() => expect(screen.queryByText('Bob Member')).not.toBeInTheDocument());
    expect(deleted).toEqual([BOB_ID]);
    expect(screen.getByRole('heading', { name: 'Project members' })).toHaveFocus();
  });

  it('confirms leave, POSTs leave, refreshes lists and redirects to the workspace', async () => {
    let leavePosts = 0;
    let memberGets = 0;
    mockProject({ canLeaveProject: true });
    server.use(
      http.get(MEMBERS_URL, () => {
        memberGets += 1;
        return HttpResponse.json([ada, bob]);
      }),
      http.post(`${PROJECT_URL}/leave`, () => {
        leavePosts += 1;
        return new HttpResponse(null, { status: 204 });
      }),
    );
    const user = userEvent.setup();
    renderWithApi(<ProjectMembersSection workspaceSlug={SLUG} projectKey={KEY} />);
    await screen.findByText('Bob Member');
    const getsBeforeLeave = memberGets;

    await user.click(screen.getByRole('button', { name: 'Leave project' }));
    let dialog = screen.getByRole('dialog', { name: 'Leave this project?' });
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(leavePosts).toBe(0);

    await user.click(screen.getByRole('button', { name: 'Leave project' }));
    dialog = screen.getByRole('dialog', { name: 'Leave this project?' });
    await user.click(within(dialog).getByRole('button', { name: 'Leave project' }));

    await waitFor(() => {
      expect(leavePosts).toBe(1);
    });
    await waitFor(() => {
      expect(routerReplaceMock).toHaveBeenCalledWith(routes.workspace(SLUG));
    });
    await waitFor(() => {
      expect(memberGets).toBeGreaterThan(getsBeforeLeave);
    });
  });

  it('keeps focus on the heading after a successful remove when refetch finishes later', async () => {
    const state = mockProject();
    let deleted = false;
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    server.use(
      http.get(MEMBERS_URL, async () => {
        if (deleted) await gate;
        return HttpResponse.json(state.members);
      }),
      http.delete(`${MEMBERS_URL}/:userId`, ({ params }) => {
        deleted = true;
        state.members = state.members.filter((m) => m.userId !== params.userId);
        return new HttpResponse(null, { status: 204 });
      }),
    );
    const user = userEvent.setup();
    renderWithApi(<ProjectMembersSection workspaceSlug={SLUG} projectKey={KEY} />);
    const rowTrigger = await screen.findByRole('button', { name: 'Actions: Bob Member' });

    await user.click(rowTrigger);
    await user.click(await screen.findByRole('menuitem', { name: 'Remove' }));
    const dialog = screen.getByRole('dialog', { name: 'Remove from project?' });
    await user.click(within(dialog).getByRole('button', { name: 'Remove' }));

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    // The row is still on screen: the post-delete GET has not answered yet.
    expect(screen.getByText('Bob Member')).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Project members' })).toHaveFocus();
    });

    act(() => {
      releaseGate();
    });
    await waitFor(() => expect(screen.queryByText('Bob Member')).not.toBeInTheDocument());
    expect(rowTrigger.isConnected).toBe(false);
    expect(screen.getByRole('heading', { name: 'Project members' })).toHaveFocus();
  });

  it('treats a 404 leave as already left: closes dialog and navigates to workspace', async () => {
    mockProject({ canLeaveProject: true });
    server.use(
      http.post(`${PROJECT_URL}/leave`, () =>
        HttpResponse.json(
          {
            statusCode: 404,
            code: 'project.member_not_found',
            message: 'No longer a project member',
          },
          { status: 404 },
        ),
      ),
    );
    const user = userEvent.setup();
    renderWithApi(<ProjectMembersSection workspaceSlug={SLUG} projectKey={KEY} />);

    await user.click(await screen.findByRole('button', { name: 'Leave project' }));
    const dialog = screen.getByRole('dialog', { name: 'Leave this project?' });
    await user.click(within(dialog).getByRole('button', { name: 'Leave project' }));

    await waitFor(() => {
      expect(routerReplaceMock).toHaveBeenCalledWith(routes.workspace(SLUG));
    });
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it.each([204, 404])(
    'shows no access error while redirecting after a leave answered %i',
    async (status) => {
      let left = false;
      mockProject({ memberRole: 'MEMBER', canManageMembers: false });
      const gone = () =>
        HttpResponse.json({ statusCode: 404, code: 'project.not_found' }, { status: 404 });
      server.use(
        http.get(PROJECT_URL, () => (left ? gone() : HttpResponse.json(projectFixture()))),
        http.get(MEMBERS_URL, () => (left ? gone() : HttpResponse.json([ada, bob]))),
        http.post(`${PROJECT_URL}/leave`, () => {
          left = true;
          return status === 204 ? new HttpResponse(null, { status }) : gone();
        }),
      );
      const user = userEvent.setup();
      const { queryClient } = renderWithApi(
        <ProjectMembersSection workspaceSlug={SLUG} projectKey={KEY} />,
      );

      // As in the app, where refused data does not stay in the cache.
      keepRefusedDataOut(queryClient, {
        covers: () => true,
        refuses: (error) => hasApiStatus(error, 404),
      });

      await user.click(await screen.findByRole('button', { name: 'Leave project' }));
      const dialog = screen.getByRole('dialog', { name: 'Leave this project?' });
      await user.click(within(dialog).getByRole('button', { name: 'Leave project' }));

      await waitFor(() => {
        expect(
          queryClient.getQueryState(
            getProjectListMembersQueryKey(SLUG, KEY, { includeBlocked: 'true' }),
          )?.status,
        ).toBe('error');
      });
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
      expect(routerReplaceMock).toHaveBeenCalledWith(routes.workspace(SLUG));
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      expect(screen.getByRole('status', { name: 'Loading project members' })).toBeInTheDocument();
    },
  );

  it.each([
    ['add', 'canManageMembers', 'Add member to project'],
    ['remove', 'canManageMembers', 'Remove from project?'],
    ['leave', 'canLeaveProject', 'Leave this project?'],
  ] as const)('closes the %s dialog when its permission goes away', async (kind, flag, title) => {
    const state = mockProject();
    const user = userEvent.setup();
    const { queryClient } = renderWithApi(
      <ProjectMembersSection workspaceSlug={SLUG} projectKey={KEY} />,
    );

    if (kind === 'remove') {
      await user.click(await screen.findByRole('button', { name: 'Actions: Bob Member' }));
      await user.click(await screen.findByRole('menuitem', { name: 'Remove' }));
    } else {
      const name = kind === 'add' ? 'Add' : 'Leave project';
      await user.click(await screen.findByRole('button', { name }));
    }
    expect(screen.getByRole('dialog', { name: title })).toBeInTheDocument();

    state.project = { ...state.project, [flag]: false };
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: getProjectGetByKeyQueryKey(SLUG, KEY) });
    });

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Project members' })).toHaveFocus();
    });
  });

  it('closes the add dialog when a lost answer had added the person', async () => {
    const state = mockProject();
    server.use(
      http.post(MEMBERS_URL, () => {
        state.members = [...state.members, carol];
        state.candidates = [];
        return HttpResponse.error();
      }),
    );
    const user = userEvent.setup();
    renderWithApi(<ProjectMembersSection workspaceSlug={SLUG} projectKey={KEY} />);

    await user.click(await screen.findByRole('button', { name: 'Add' }));
    const dialog = screen.getByRole('dialog');
    await user.click(await within(dialog).findByRole('button', { name: 'Workspace member' }));
    await user.click(await screen.findByRole('option', { name: 'Carol New' }));
    await user.click(within(dialog).getByRole('button', { name: 'Add' }));

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(screen.getByText('Carol New')).toBeInTheDocument();
  });

  it.each(['a lost answer', 'project.member_not_found'])(
    'closes the remove dialog as done on %s',
    async (kind) => {
      const state = mockProject();
      server.use(
        http.delete(`${MEMBERS_URL}/:userId`, () => {
          if (kind !== 'a lost answer') {
            return HttpResponse.json({ statusCode: 404, code: kind }, { status: 404 });
          }
          state.members = [ada];
          return HttpResponse.error();
        }),
      );
      const user = userEvent.setup();
      renderWithApi(<ProjectMembersSection workspaceSlug={SLUG} projectKey={KEY} />);

      await user.click(await screen.findByRole('button', { name: 'Actions: Bob Member' }));
      await user.click(await screen.findByRole('menuitem', { name: 'Remove' }));
      const dialog = screen.getByRole('dialog');
      await user.click(within(dialog).getByRole('button', { name: 'Remove' }));

      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    },
  );

  it('keeps the remove dialog and its failure on project.not_found', async () => {
    mockProject();
    server.use(
      http.delete(`${MEMBERS_URL}/:userId`, () =>
        HttpResponse.json({ statusCode: 404, code: 'project.not_found' }, { status: 404 }),
      ),
    );
    const user = userEvent.setup();
    renderWithApi(<ProjectMembersSection workspaceSlug={SLUG} projectKey={KEY} />);

    await user.click(await screen.findByRole('button', { name: 'Actions: Bob Member' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Remove' }));
    const dialog = screen.getByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Remove' }));

    expect(await within(dialog).findByText('Couldn’t remove the member')).toBeInTheDocument();
  });

  it('speaks Russian with accessible names and returns focus after closing a modal', async () => {
    mockProject();
    const user = userEvent.setup();
    renderWithApi(<ProjectMembersSection workspaceSlug={SLUG} projectKey={KEY} />, {
      locale: 'ru',
    });

    const addButton = await screen.findByRole('button', { name: 'Добавить' });
    expect(screen.getByRole('heading', { name: 'Участники проекта' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'К проекту' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Роль: Участник, Bob Member' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Выйти из проекта' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Действия: Bob Member' })).toBeInTheDocument();

    await user.click(addButton);
    const dialog = screen.getByRole('dialog', { name: 'Добавить участника в проект' });
    expect(dialog).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Отмена' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    await waitFor(() => expect(addButton).toHaveFocus());
  });
});
