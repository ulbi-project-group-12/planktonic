import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { describe, expect, it, vi } from 'vitest';
import { useWorkspaceMembers } from '@/entities/workspace';
import { server } from '@/shared/api-mocks-node';
import {
  createQueryClient,
  getAuthMeQueryKey,
  getProjectListMembersQueryKey,
  getWorkspaceListMembersQueryKey,
  type WorkspaceListMembers200Item,
} from '@/shared/api';
import { renderWithApi } from '@/shared/lib/testing';
import { WorkspaceMembersSection } from './workspace-members-section';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));

const SLUG = 'blocked-section';
const MEMBERS = `*/api/workspaces/${SLUG}/members`;
const olga = { userId: '019a8f00-0000-7000-8000-000000000001', name: 'Olga', role: 'OWNER' };
const ivan = { userId: '019a8f00-0000-7000-8000-000000000002', name: 'Ivan', role: 'MEMBER' };
const boris = {
  userId: '019a8f00-0000-7000-8000-000000000003',
  name: 'Boris',
  role: 'ADMIN',
  blocked: true,
};

/** Like the api: the blocked are in the answer only for a request that asks for them. */
function mockRoster(...rows: Record<string, unknown>[]) {
  const state = { rows };
  server.use(
    http.get(MEMBERS, ({ request }) =>
      HttpResponse.json(
        new URL(request.url).searchParams.get('includeBlocked') === 'true'
          ? state.rows
          : state.rows.filter((row) => !row.blocked),
      ),
    ),
    http.get(`*/api/workspaces/${SLUG}`, () =>
      HttpResponse.json({
        id: '019a8f00-0000-7000-8000-000000000010',
        name: 'Team',
        slug: SLUG,
        role: 'OWNER',
        canCreateProject: true,
      }),
    ),
  );
  return state;
}

function open(extra?: React.ReactNode) {
  const queryClient = createQueryClient({ retry: false });
  queryClient.setQueryData(getAuthMeQueryKey(), {
    id: olga.userId,
    name: olga.name,
    email: 'olga@users.invalid',
    locale: 'en',
    tz: 'UTC',
  });
  renderWithApi(
    <>
      <WorkspaceMembersSection workspaceSlug={SLUG} />
      {extra}
    </>,
    { queryClient },
  );
  return queryClient;
}

const row = async (name: string) =>
  within((await screen.findByText(name)).closest<HTMLElement>('[role="row"]')!);
const removeButton = () => screen.findByRole('button', { name: 'Remove Boris' });
const confirm = async () => {
  await userEvent.click(await removeButton());
  const dialog = within(screen.getByRole('dialog', { name: 'Remove from the workspace?' }));
  await userEvent.click(dialog.getByRole('button', { name: 'Remove' }));
  return dialog;
};
const closed = () => waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

describe('blocked members of a workspace (UL-1106)', () => {
  it('have a mark and can only be removed', async () => {
    mockRoster(olga, ivan, boris);
    open();

    const blocked = await row('Boris');
    expect(blocked.getByText('Blocked')).toBeVisible();
    expect(blocked.getByText('Admin')).toBeVisible();
    expect(blocked.getAllByRole('button').map((button) => button.textContent)).toEqual(['Remove']);

    const active = await row('Ivan');
    expect(active.queryByText('Blocked')).not.toBeInTheDocument();
    expect(await active.findByRole('button', { name: 'Role: Member, Ivan' })).toBeVisible();
    expect(active.getByRole('button', { name: 'Message Ivan' })).toBeVisible();
    expect(active.queryByRole('button', { name: 'Remove Ivan' })).not.toBeInTheDocument();
  });

  it('a blocked owner has the mark and no button', async () => {
    mockRoster({ ...olga, userId: ivan.userId, name: 'Pavel', blocked: true }, boris);
    open();

    const owner = await row('Pavel');
    expect(owner.getByText('Blocked')).toBeVisible();
    expect(owner.queryByRole('button')).not.toBeInTheDocument();
  });

  it('are removed after a confirmation, and the focus goes to the heading', async () => {
    const state = mockRoster(olga, ivan, boris);
    const removed = vi.fn();
    server.use(
      http.delete(`${MEMBERS}/:userId`, ({ params }) => {
        removed(params.userId);
        state.rows = state.rows.filter(({ userId }) => userId !== params.userId);
        return new HttpResponse(null, { status: 204 });
      }),
    );
    const queryClient = open();
    const projectList = getProjectListMembersQueryKey(SLUG, 'WEB', { includeBlocked: 'true' });
    queryClient.setQueryData(projectList, []);

    await userEvent.click(await removeButton());
    const dialog = within(screen.getByRole('dialog', { name: 'Remove from the workspace?' }));
    expect(dialog.getByText(/^Boris will lose access/)).toBeVisible();
    await userEvent.click(dialog.getByRole('button', { name: 'Cancel' }));
    await closed();
    expect(await removeButton()).toHaveFocus();
    expect(removed).not.toHaveBeenCalled();

    await confirm();
    await closed();
    expect(removed).toHaveBeenCalledExactlyOnceWith(boris.userId);
    expect(screen.getByRole('heading', { name: 'Members' })).toHaveFocus();
    await waitFor(() => expect(screen.queryByText('Boris')).not.toBeInTheDocument());
    // The removal from the workspace emptied their place in its projects too.
    expect(queryClient.getQueryState(projectList)?.isInvalidated).toBe(true);
  });

  it('keep the window open on a refusal, without the failure in the next one', async () => {
    mockRoster(olga, ivan, boris);
    server.use(
      http.delete(`${MEMBERS}/:userId`, () =>
        HttpResponse.json(
          { statusCode: 409, code: 'workspace.member_changed', message: 'Changed' },
          { status: 409 },
        ),
      ),
    );
    open();

    const dialog = await confirm();
    expect(await dialog.findByRole('alert')).toHaveTextContent('Couldn’t remove the member');
    await userEvent.click(dialog.getByRole('button', { name: 'Cancel' }));
    await closed();
    await userEvent.click(await removeButton());
    expect(within(screen.getByRole('dialog')).queryByRole('alert')).not.toBeInTheDocument();
  });

  it.each(['a lost answer', 'workspace.member_not_found'])(
    'close the window when %s means that they are out',
    async (answer) => {
      const state = mockRoster(olga, ivan, boris);
      server.use(
        http.delete(`${MEMBERS}/:userId`, () => {
          state.rows = [olga, ivan];
          return answer === 'a lost answer'
            ? HttpResponse.error()
            : HttpResponse.json(
                { statusCode: 404, code: answer, message: 'Not found' },
                { status: 404 },
              );
        }),
      );
      open();

      await confirm();
      await closed();
      expect(screen.getByRole('heading', { name: 'Members' })).toHaveFocus();
      await waitFor(() => expect(screen.queryByText('Boris')).not.toBeInTheDocument());
    },
  );

  it('close the window on workspace.member_not_found before the list is read again', async () => {
    mockRoster(olga, ivan, boris);
    const reread = Promise.withResolvers<undefined>();
    server.use(
      http.delete(`${MEMBERS}/:userId`, () => {
        server.use(
          http.get(MEMBERS, async () => {
            await reread.promise;
            return HttpResponse.json([olga, ivan]);
          }),
        );
        return HttpResponse.json(
          { statusCode: 404, code: 'workspace.member_not_found', message: 'Not found' },
          { status: 404 },
        );
      }),
    );
    open();

    await confirm();
    await closed();
    expect(screen.getByText('Boris')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Members' })).toHaveFocus();

    reread.resolve(undefined);
    await waitFor(() => expect(screen.queryByText('Boris')).not.toBeInTheDocument());
  });

  it('close the window when the account is unblocked meanwhile', async () => {
    const state = mockRoster(olga, ivan, boris);
    const queryClient = open();
    await userEvent.click(await removeButton());

    state.rows = [olga, ivan, { ...boris, blocked: undefined }];
    await act(() =>
      queryClient.invalidateQueries({ queryKey: getWorkspaceListMembersQueryKey(SLUG) }),
    );

    await closed();
    expect((await row('Boris')).queryByText('Blocked')).not.toBeInTheDocument();
  });

  it('stay out of the list that the other screens read', async () => {
    mockRoster(olga, ivan, boris);
    function Directory() {
      const { data } = useWorkspaceMembers(SLUG);
      return <p>Directory: {data?.map(({ name }) => name).join(', ')}</p>;
    }
    const queryClient = open(<Directory />);

    await removeButton();
    expect(await screen.findByText('Directory: Olga, Ivan')).toBeVisible();
    expect(
      queryClient.getQueryData<WorkspaceListMembers200Item[]>(
        getWorkspaceListMembersQueryKey(SLUG),
      ),
    ).toEqual([olga, ivan]);
  });
});
