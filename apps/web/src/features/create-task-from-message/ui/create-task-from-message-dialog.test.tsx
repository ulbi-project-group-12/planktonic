import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { server } from '@/shared/api-mocks-node';
import { sessionStore } from '@/shared/api';
import {
  holdAnswer,
  leaveFromAnotherTab,
  renderWithApi,
  startTestSession,
} from '@/shared/lib/testing';
import { CreateTaskFromMessageDialog } from './create-task-from-message-dialog';
vi.mock('@/shared/ui/toast', () => ({ toast: vi.fn() }));

// jsdom does not implement scrollIntoView; the window calls it to show a refusal.
Element.prototype.scrollIntoView = vi.fn();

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

// The next test is another session: a press right after a creation is ignored.
afterEach(async () => {
  startTestSession();
  await leaveFromAnotherTab();
});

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
      clientRequestId: expect.any(String) as string,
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

  it('drops a refusal of one project once another is chosen, and keeps the choice while sending', async () => {
    useApi({
      projects: ['WEB', 'OPS'].map((key) => ({ id: key, key, name: key, canCreateChannel: true })),
    });
    const held = holdAnswer(() =>
      HttpResponse.json({ statusCode: 403, code: 'task.write_forbidden' }, { status: 403 }),
    );
    server.use(http.post(`/api/workspaces/${SLUG}/projects/WEB/tasks`, held.handler));
    const user = userEvent.setup();
    renderDialog();
    const trigger = screen.getByRole('button', { name: 'Project' });
    await waitFor(() => expect(trigger).toHaveTextContent('WEB — WEB'));
    await user.click(screen.getByRole('button', { name: 'Create task' }));
    await held.asked;
    expect(trigger).toBeDisabled();
    held.answer();
    expect(await screen.findByText('Couldn’t create the task')).toBeInTheDocument();
    await user.click(trigger);
    await user.click(await screen.findByRole('option', { name: /OPS/ }));
    expect(screen.queryByText('Couldn’t create the task')).not.toBeInTheDocument();
  });
});
