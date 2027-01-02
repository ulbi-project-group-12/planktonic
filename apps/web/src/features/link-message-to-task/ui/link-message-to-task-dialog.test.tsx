import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { server } from '@/shared/api-mocks-node';
import { sessionStore } from '@/shared/api';
import { renderWithApi } from '@/shared/lib/testing';
import { LinkMessageToTaskDialog } from './link-message-to-task-dialog';
import { holdAnswer, leaveFromAnotherTab, startTestSession } from '@/shared/lib/testing';
import { Conceal } from '@/shared/ui';
import { toast } from '@/shared/ui/toast';
vi.mock('@/shared/ui/toast', () => ({ toast: vi.fn() }));

const SLUG = 'team';
const MESSAGE_ID = '0198e99f-5b4d-7b3f-b58f-0e675c876ec1';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
}));

function task(number: number, title: string) {
  return {
    id: `0198e99f-5b4d-7b3f-b58f-${String(number).padStart(12, '0')}`,
    key: `WEB-${String(number)}`,
    number,
    title,
    description: '',
    status: 'TODO',
    author: { id: '0198e99f-5b4d-7b3f-b58f-0e675c876ec2', name: 'Ann' },
    version: 1,
    createdAt: '2026-12-07T09:00:00.000Z',
  };
}

function useApi(linkStatus: 200 | 403 = 200) {
  let linked: string | undefined;
  server.use(
    http.get(`/api/workspaces/${SLUG}/projects/WEB/tasks`, () =>
      HttpResponse.json([task(1, 'Login page'), task(2, 'Signup form')]),
    ),
    http.put(
      `/api/workspaces/${SLUG}/projects/WEB/tasks/:taskKey/linked-messages/:messageId`,
      ({ params }) => {
        if (linkStatus === 403) {
          return HttpResponse.json(
            {
              statusCode: 403,
              code: 'task.link_message_forbidden',
              message: 'forbidden',
              error: 'Forbidden',
            },
            { status: 403 },
          );
        }
        linked = `${String(params.taskKey)}:${String(params.messageId)}`;
        return HttpResponse.json({
          messageId: MESSAGE_ID,
          channelId: '0198e99f-5b4d-7b3f-b58f-0e675c876ed2',
          authorName: 'Ann',
          preview: 'text',
          deleted: false,
          linkedAt: '2026-12-10T10:00:00.000Z',
        });
      },
    ),
  );
  return () => linked;
}

function renderDialog(channelProjectKey: string | null = 'WEB') {
  const onClose = vi.fn();
  renderWithApi(
    <LinkMessageToTaskDialog
      workspaceSlug={SLUG}
      messageId={MESSAGE_ID}
      channelProjectKey={channelProjectKey}
      isShown
      onClose={onClose}
    />,
    { locale: 'en' },
  );
  return { onClose };
}

describe('LinkMessageToTaskDialog', () => {
  beforeEach(() => {
    sessionStore.setState({ accessToken: undefined });
  });

  it('finds a task of the channel project by title and links the message to it', async () => {
    const linked = useApi();
    const { onClose } = renderDialog();

    await userEvent.type(await screen.findByLabelText('Task key or title'), 'signup');
    expect(screen.queryByText('Login page')).not.toBeInTheDocument();
    await userEvent.click(await screen.findByRole('button', { name: /WEB-2/ }));

    await waitFor(() => {
      expect(onClose).toHaveBeenCalled();
    });
    expect(linked()).toBe(`WEB-2:${MESSAGE_ID}`);
  });

  it('keeps the dialog open with the server reason on a 403', async () => {
    useApi(403);
    const { onClose } = renderDialog();

    await userEvent.click(await screen.findByRole('button', { name: /WEB-1/ }));

    expect(await screen.findByText('Couldn’t link the message')).toBeInTheDocument();
    expect(screen.getByText('You cannot link this message to the task.')).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('asks for a project first in a DM', async () => {
    useApi();
    const asked: string[] = [];
    server.use(
      http.get('*/tasks', ({ request }) => {
        asked.push(request.url);
        return HttpResponse.json([]);
      }),
      http.get(`/api/workspaces/${SLUG}/projects`, () =>
        HttpResponse.json([
          { id: 'p1', key: 'WEB', name: 'Website', description: '', canCreateChannel: true },
        ]),
      ),
    );
    renderDialog(null);

    expect(await screen.findByLabelText('Project')).toBeInTheDocument();
    expect(screen.queryByLabelText('Task key or title')).not.toBeInTheDocument();
    // The tasks would be asked for before the projects are answered.
    expect(asked).toEqual([]);
  });
});

describe('an answer after the session ended', () => {
  it.each([
    ['before anyone signs in', false],
    ['after somebody else signed in', true],
  ])('raises no toast %s', async (_name, nextUserSignsIn) => {
    startTestSession();
    useApi();
    const held = holdAnswer(() => HttpResponse.json({ messageId: MESSAGE_ID }));
    server.use(
      http.put(
        `/api/workspaces/${SLUG}/projects/WEB/tasks/:taskKey/linked-messages/:messageId`,
        held.handler,
      ),
    );
    const { queryClient } = renderWithApi(
      <LinkMessageToTaskDialog
        workspaceSlug={SLUG}
        messageId={MESSAGE_ID}
        channelProjectKey="WEB"
        isShown
        onClose={vi.fn()}
      />,
    );
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: /WEB-1/ }));
    await held.asked;

    await leaveFromAnotherTab({ nextUserSignsIn });
    held.answer();
    await waitFor(() => {
      expect(queryClient.isMutating()).toBe(0);
    });

    expect(toast).not.toHaveBeenCalled();
  });
});

it('links nothing while the feed of the message is concealed, and says why (UL-1120)', async () => {
  const linked = useApi();
  const dialog = (isConcealed: boolean) => (
    <Conceal isConcealed={isConcealed}>
      <LinkMessageToTaskDialog
        workspaceSlug={SLUG}
        messageId={MESSAGE_ID}
        channelProjectKey="WEB"
        isShown
        onClose={vi.fn()}
      />
    </Conceal>
  );
  const { rerender } = renderWithApi(dialog(false));
  const task = () => screen.findByRole('button', { name: /Login page/ });
  expect(await task()).toBeEnabled();
  rerender(dialog(true));
  expect(await task()).toBeDisabled();
  expect(screen.getByText(/once the page has loaded again/)).not.toHaveClass('invisible');
  rerender(dialog(false));
  await userEvent.click(await task());
  await waitFor(() => {
    expect(linked()).toBe(`WEB-1:${MESSAGE_ID}`);
  });
});
