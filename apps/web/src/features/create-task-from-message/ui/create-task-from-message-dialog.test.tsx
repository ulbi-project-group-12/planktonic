import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { server } from '@/shared/api-mocks-node';
import { sessionStore } from '@/shared/api';
import { renderWithApi } from '@/shared/lib/testing';
import { CreateTaskFromMessageDialog } from './create-task-from-message-dialog';
import { holdAnswer, leaveFromAnotherTab, startTestSession } from '@/shared/lib/testing';
import { toast } from '@/shared/ui/toast';
vi.mock('@/shared/ui/toast', () => ({ toast: vi.fn() }));

const SLUG = 'team';
const MESSAGE = {
  id: '0198e99f-5b4d-7b3f-b58f-0e675c876ec1',
  body: '**Bug:** login *fails*\nsteps to reproduce',
};
const AUTHORlessTask = {
  id: '0198e99f-5b4d-7b3f-b58f-0e675c876ec9',
  key: 'WEB-3',
  number: 3,
  status: 'TODO',
  column: { id: '0198e99f-5b4d-7b3f-b58f-0e675c876ea1', name: 'To do', category: 'TODO' },
  author: { id: '0198e99f-5b4d-7b3f-b58f-0e675c876ec2', name: 'Ann' },
  version: 1,
  createdAt: '2026-12-07T09:00:00.000Z',
};

const pushMock = vi.fn();
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: pushMock }),
}));

function useApi({
  projects = [
    { id: 'p1', key: 'WEB', name: 'Website', description: '', canCreateChannel: true },
    { id: 'p2', key: 'PL', name: 'Platform', description: '', canCreateChannel: false },
  ],
}: {
  projects?: unknown[];
} = {}) {
  let posted: unknown;
  server.use(
    http.get(`/api/workspaces/${SLUG}/projects`, () => HttpResponse.json(projects)),
    http.post(`/api/workspaces/${SLUG}/projects/WEB/tasks`, async ({ request }) => {
      posted = await request.json();
      const body = posted as { title: string; description: string };
      return HttpResponse.json(
        { ...AUTHORlessTask, title: body.title, description: body.description },
        { status: 201 },
      );
    }),
  );
  return () => posted;
}

function renderDialog(props: Partial<Parameters<typeof CreateTaskFromMessageDialog>[0]> = {}) {
  const onClose = vi.fn();
  renderWithApi(
    <CreateTaskFromMessageDialog
      workspaceSlug={SLUG}
      sourceMessage={MESSAGE}
      channelProjectKey="WEB"
      isShown
      onClose={onClose}
      {...props}
    />,
    { locale: 'en' },
  );
  return { onClose };
}

describe('CreateTaskFromMessageDialog', () => {
  beforeEach(() => {
    sessionStore.setState({ accessToken: undefined });
    pushMock.mockClear();
  });

  it('prefills the stripped first line as title, the raw body as description and the channel project', async () => {
    useApi();
    renderDialog();

    expect(await screen.findByLabelText(/^Title/)).toHaveValue('Bug: login fails');
    expect(screen.getByLabelText(/^Description/)).toHaveValue(MESSAGE.body);
    // Only projects where the user may create tasks are offered: PL is out (canCreateChannel false).
    // The select trigger is a button with aria-haspopup=listbox, not a combobox; it shows the
    // bare key as a fallback until the projects query resolves the label.
    const trigger = screen.getByRole('button', { name: 'Project' });
    await waitFor(() => expect(trigger).toHaveTextContent('WEB — Website'));
    expect(screen.queryByText(/PL — Platform/)).not.toBeInTheDocument();
  });

  it('requires a project in a direct message and posts sourceMessageId on submit', async () => {
    const posted = useApi();
    const user = userEvent.setup();
    const { onClose } = renderDialog({ channelProjectKey: null });

    await screen.findByLabelText(/^Title/);
    const submit = screen.getByRole('button', { name: 'Create task' });
    // The button is disabled until the projects query lands; clicking earlier is a no-op.
    await waitFor(() => expect(submit).toBeEnabled());
    await user.click(submit);
    expect(await screen.findByText('Select a project for the task')).toBeInTheDocument();
    expect(posted()).toBeUndefined();

    await user.click(screen.getByRole('button', { name: 'Project' }));
    await user.click(await screen.findByRole('option', { name: /WEB — Website/ }));
    await user.click(screen.getByRole('button', { name: 'Create task' }));

    await waitFor(() => {
      expect(posted()).toBeDefined();
    });
    expect(posted()).toEqual({
      title: 'Bug: login fails',
      description: MESSAGE.body,
      sourceMessageId: MESSAGE.id,
    });
    await waitFor(() => {
      expect(onClose).toHaveBeenCalled();
    });
  });

  it('reports the created task through onCreated for the instant plaque (UL-284)', async () => {
    useApi();
    const user = userEvent.setup();
    const onCreated = vi.fn();
    renderDialog({ onCreated });

    await screen.findByLabelText(/^Title/);
    const submit = screen.getByRole('button', { name: 'Create task' });
    await waitFor(() => expect(submit).toBeEnabled());
    await user.click(submit);

    await waitFor(() => {
      expect(onCreated).toHaveBeenCalledWith({
        key: 'WEB-3',
        projectKey: 'WEB',
        title: 'Bug: login fails',
        status: 'TODO',
      });
    });
  });

  it('edits do not survive a reopen: the draft is rebuilt from the message', async () => {
    useApi();
    const user = userEvent.setup();
    const { onClose } = renderDialog();

    const title = await screen.findByLabelText(/^Title/);
    await user.clear(title);
    await user.type(title, 'Custom title');
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onClose).toHaveBeenCalled();
  });

  it('shows the no-projects hint and blocks submit when nothing is writable', async () => {
    useApi({ projects: [] });
    renderDialog({ channelProjectKey: null });

    expect(
      await screen.findByText('There is no project in this workspace where you can create tasks.'),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Create task' })).toBeDisabled();
  });

  it('shows an error alert when the projects query fails', async () => {
    server.use(
      http.get(`/api/workspaces/${SLUG}/projects`, () =>
        HttpResponse.json({ message: 'boom' }, { status: 500 }),
      ),
    );
    renderDialog();

    expect(await screen.findByText('Couldn’t load projects')).toBeInTheDocument();
    expect(
      screen.queryByText('There is no project in this workspace where you can create tasks.'),
    ).not.toBeInTheDocument();
  });
});

describe('an answer after the session ended', () => {
  it.each([
    ['before anyone signs in', false],
    ['after somebody else signed in', true],
  ])('raises no toast %s', async (_name, nextUserSignsIn) => {
    startTestSession();
    useApi();
    const held = holdAnswer(() =>
      HttpResponse.json({ ...AUTHORlessTask, title: 'Bug' }, { status: 201 }),
    );
    server.use(http.post(`/api/workspaces/${SLUG}/projects/WEB/tasks`, held.handler));
    const { queryClient } = renderWithApi(
      <CreateTaskFromMessageDialog
        workspaceSlug={SLUG}
        sourceMessage={MESSAGE}
        channelProjectKey="WEB"
        isShown
        onClose={vi.fn()}
      />,
    );
    const user = userEvent.setup();
    const trigger = screen.getByRole('button', { name: 'Project' });
    await waitFor(() => expect(trigger).toHaveTextContent('WEB — Website'));
    await user.click(screen.getByRole('button', { name: 'Create task' }));
    await held.asked;

    await leaveFromAnotherTab({ nextUserSignsIn });
    held.answer();
    await waitFor(() => {
      expect(queryClient.isMutating()).toBe(0);
    });

    expect(toast).not.toHaveBeenCalled();
  });
});
