import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { server } from '@/shared/api-mocks-node';
import { sessionStore, type WorkspaceListMembers200Item } from '@/shared/api';
import { renderWithApi } from '@/shared/lib/testing';
import { WorkspaceMembersSection } from './workspace-members-section';

const SLUG = 'transfer-team';
const toast = vi.hoisted(() => vi.fn());
vi.mock('@/shared/ui/toast', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/shared/ui/toast')>()),
  toast,
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));

const ME = '019a8f00-0000-7000-8000-000000000002';
const MARIA = '019a8f00-0000-7000-8000-000000000003';

let roster: WorkspaceListMembers200Item[];
let calls: string[];

/** The server: the roster, the viewer's own role in it, and the transfer. */
function mockServer(answer?: () => Response | undefined) {
  server.use(
    http.get(`*/api/workspaces/${SLUG}/members`, () => HttpResponse.json(roster)),
    http.get(`*/api/workspaces/${SLUG}`, () =>
      HttpResponse.json({
        id: '019a8f00-0000-7000-8000-000000000010',
        name: 'Team',
        slug: SLUG,
        role: roster.find(({ userId }) => userId === ME)?.role,
        canCreateProject: true,
      }),
    ),
    http.post(`*/api/workspaces/${SLUG}/members/:userId/ownership`, ({ params }) => {
      calls.push(String(params.userId));
      const refusal = answer?.();
      if (refusal) return refusal;
      roster = roster.map((item) => ({
        ...item,
        role: item.userId === params.userId ? 'OWNER' : item.role === 'OWNER' ? 'ADMIN' : item.role,
      }));
      return HttpResponse.json(roster.find(({ userId }) => userId === params.userId));
    }),
  );
}

const refuse = (status: number, code: string) =>
  HttpResponse.json({ statusCode: status, code, message: 'refused', error: 'x' }, { status });

async function openDialog() {
  renderWithApi(<WorkspaceMembersSection workspaceSlug={SLUG} />);
  await userEvent.click(await screen.findByRole('button', { name: 'Role: Admin, Мария Соколова' }));
  await userEvent.click(await screen.findByRole('menuitem', { name: 'Transfer the workspace…' }));
  return screen.findByRole('dialog', { name: 'Transfer the workspace' });
}

const press = (dialog: HTMLElement, name: string) =>
  userEvent.click(within(dialog).getByRole('button', { name }));

const expectDone = () =>
  waitFor(() => {
    expect(toast).toHaveBeenCalledExactlyOnceWith({
      palette: 'success',
      title: 'Мария Соколова is now the owner. You are an admin.',
    });
  });

describe('TransferWorkspaceDialog', () => {
  beforeEach(() => {
    calls = [];
    toast.mockClear();
    sessionStore.setState({ accessToken: undefined });
    roster = [
      { userId: ME, name: 'Александр Касиков', role: 'OWNER' },
      { userId: MARIA, name: 'Мария Соколова', role: 'ADMIN' },
    ];
  });

  it('names the person and the consequence, and transfers only after the confirmation', async () => {
    mockServer();
    const dialog = await openDialog();

    expect(dialog).toHaveTextContent('Мария Соколова will become the owner');
    expect(dialog).toHaveTextContent('Only the new owner can give the workspace back.');
    const confirm = within(dialog).getByRole('button', { name: 'Transfer' });
    expect(dialog).toContainElement(document.activeElement as HTMLElement);
    expect(confirm).not.toHaveFocus();
    expect(calls).toEqual([]);

    await userEvent.dblClick(confirm);
    await expectDone();
    expect(calls).toEqual([MARIA]);
    // The roster follows and the owner's controls go, with the focus on something still there.
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: /^Role:/ })).not.toBeInTheDocument();
    });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Members' })).toHaveFocus();
    });
  });

  it('sends one request while the answer is on its way', async () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    mockServer();
    server.use(
      http.post(`*/api/workspaces/${SLUG}/members/:userId/ownership`, async ({ params }) => {
        calls.push(String(params.userId));
        await held;
        return HttpResponse.json({ userId: MARIA, name: 'Мария Соколова', role: 'OWNER' });
      }),
    );
    const dialog = await openDialog();
    await press(dialog, 'Transfer');
    await press(dialog, 'Transferring…');
    await waitFor(() => {
      expect(calls).toHaveLength(1);
    });
    release();
    await expectDone();
    expect(calls).toEqual([MARIA]);
  });

  it('changes nothing on Cancel and returns the focus to the role button', async () => {
    mockServer();
    await press(await openDialog(), 'Cancel');
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Role: Admin, Мария Соколова' })).toHaveFocus();
    });
    expect(calls).toEqual([]);
  });

  it('confirms the identity when the api asks for it, then transfers', async () => {
    let proved = false;
    mockServer(() => (proved ? undefined : refuse(403, 'auth.reauth_required')));
    server.use(
      http.get('*/api/auth/reauth', () =>
        HttpResponse.json({ method: 'password', expiresAt: null }),
      ),
      http.post('*/api/auth/reauth', () => {
        proved = true;
        return HttpResponse.json({ method: 'password', expiresAt: '2026-12-23T10:10:00.000Z' });
      }),
    );
    await press(await openDialog(), 'Transfer');

    const reauth = await screen.findByRole('dialog', { name: 'Confirm it’s you' });
    await userEvent.type(await within(reauth).findByLabelText('Password'), 'secret');
    await press(reauth, 'Confirm');

    await expectDone();
    expect(calls).toEqual([MARIA, MARIA]);
  });

  it('sends nothing in the next account’s session when the confirmation answers late', async () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const answered = vi.fn();
    mockServer(() => refuse(403, 'auth.reauth_required'));
    server.use(
      http.get('*/api/auth/reauth', () =>
        HttpResponse.json({ method: 'password', expiresAt: null }),
      ),
      http.post('*/api/auth/reauth', async () => {
        await held;
        answered();
        return HttpResponse.json({ method: 'password', expiresAt: '2026-12-23T10:10:00.000Z' });
      }),
    );
    sessionStore.setState({ accessToken: 'first-account' });
    await press(await openDialog(), 'Transfer');
    const reauth = await screen.findByRole('dialog', { name: 'Confirm it’s you' });
    await userEvent.type(await within(reauth).findByLabelText('Password'), 'secret');
    await press(reauth, 'Confirm');

    act(() => {
      sessionStore.setState({ accessToken: undefined });
      sessionStore.setState({ accessToken: 'second-account' });
    });
    release();
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Confirm it’s you' })).not.toBeInTheDocument();
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(answered).toHaveBeenCalledOnce();
    expect(calls).toEqual([MARIA]);
  });

  it('says that the person has left and offers no repeat', async () => {
    mockServer(() => {
      roster = roster.filter(({ userId }) => userId === ME);
      return refuse(404, 'workspace.member_not_found');
    });
    const dialog = await openDialog();
    await press(dialog, 'Transfer');

    expect(await within(dialog).findByText('The workspace was not transferred')).toBeVisible();
    expect(dialog).toHaveTextContent('This person is no longer a member of the workspace.');
    expect(within(dialog).queryByRole('button', { name: 'Transfer' })).not.toBeInTheDocument();
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: /^Role:/, hidden: true })).toBeNull();
    });
  });

  it('lets the owner repeat after a role change or a lost answer', async () => {
    const answers = [() => refuse(409, 'workspace.member_changed'), () => HttpResponse.error()];
    mockServer(() => answers.shift()?.());
    const dialog = await openDialog();

    await press(dialog, 'Transfer');
    expect(await within(dialog).findByText(/has just been changed by someone else/)).toBeVisible();
    await press(dialog, 'Transfer');
    expect(await within(dialog).findByText('No answer from the server')).toBeVisible();
    expect(dialog).toHaveTextContent('if the workspace has already been transferred, nothing will');
    await press(dialog, 'Transfer');
    await expectDone();
  });

  it.each(['ADMIN', 'MEMBER'] as const)('offers nothing to a viewer who is %s', async (role) => {
    roster = [
      { userId: ME, name: 'Александр Касиков', role },
      { userId: MARIA, name: 'Мария Соколова', role: 'OWNER' },
    ];
    mockServer();
    renderWithApi(<WorkspaceMembersSection workspaceSlug={SLUG} />);
    expect(await screen.findByText('Мария Соколова')).toBeVisible();
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: /^Role:/ })).not.toBeInTheDocument();
    });
  });
});
