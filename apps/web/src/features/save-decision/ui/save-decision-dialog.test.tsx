import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { server } from '@/shared/api-mocks-node';
import { sessionStore } from '@/shared/api';
import { renderWithApi } from '@/shared/lib/testing';
import { SaveDecisionDialog } from './save-decision-dialog';
import { holdAnswer, leaveFromAnotherTab, startTestSession } from '@/shared/lib/testing';
import { toast } from '@/shared/ui/toast';
vi.mock('@/shared/ui/toast', () => ({ toast: vi.fn() }));

const SLUG = 'team';
const MESSAGE = {
  id: '0198e99f-5b4d-7b3f-b58f-0e675c876ec1',
  body: '**Use PostgreSQL** for the main DB\nwe need JSONB',
};

const pushMock = vi.fn();
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: pushMock }),
}));

function useApi(status = 201) {
  let posted: unknown;
  server.use(
    http.post(`/api/workspaces/${SLUG}/projects/WEB/decisions`, async ({ request }) => {
      posted = await request.json();
      if (status !== 201) {
        return HttpResponse.json(
          {
            statusCode: 403,
            code: 'decision.source_message_forbidden',
            message: 'A decision cannot be saved from this message',
            error: 'Forbidden',
          },
          { status },
        );
      }
      const body = posted as { title: string; body: string };
      return HttpResponse.json(
        {
          id: '0198e99f-5b4d-7b3f-b58f-0e675c876ec9',
          projectKey: 'WEB',
          title: body.title,
          body: body.body,
          status: 'ACCEPTED',
          author: { id: '0198e99f-5b4d-7b3f-b58f-0e675c876ec2', name: 'Ann' },
          createdAt: '2026-12-10T09:00:00.000Z',
          sourceMessage: {
            messageId: MESSAGE.id,
            channelId: '0198e99f-5b4d-7b3f-b58f-0e675c876ec3',
            deleted: false,
            channelReadable: true,
          },
        },
        { status: 201 },
      );
    }),
  );
  return () => posted;
}

function renderDialog() {
  const onClose = vi.fn();
  renderWithApi(
    <SaveDecisionDialog
      workspaceSlug={SLUG}
      projectKey="WEB"
      sourceMessage={MESSAGE}
      isShown
      onClose={onClose}
    />,
    { locale: 'en' },
  );
  return { onClose };
}

describe('SaveDecisionDialog', () => {
  beforeEach(() => {
    sessionStore.setState({ accessToken: undefined });
    pushMock.mockClear();
  });

  it('prefills the title and the description from the message', async () => {
    useApi();
    renderDialog();
    expect(await screen.findByLabelText(/^Decision/)).toHaveValue('Use PostgreSQL for the main DB');
    expect(screen.getByLabelText(/^Context and reasons/)).toHaveValue(MESSAGE.body);
  });

  it('saves the decision with its source message and closes', async () => {
    const posted = useApi();
    const user = userEvent.setup();
    const { onClose } = renderDialog();

    const title = await screen.findByLabelText(/^Decision/);
    await user.clear(title);
    await user.type(title, 'Use PostgreSQL');
    await user.click(screen.getByRole('button', { name: 'Save decision' }));

    await waitFor(() => {
      expect(onClose).toHaveBeenCalled();
    });
    expect(posted()).toEqual({
      title: 'Use PostgreSQL',
      body: MESSAGE.body,
      sourceMessageId: MESSAGE.id,
    });
  });

  it('requires a title and a description', async () => {
    const posted = useApi();
    const user = userEvent.setup();
    renderDialog();

    await user.clear(await screen.findByLabelText(/^Decision/));
    await user.clear(screen.getByLabelText(/^Context and reasons/));
    await user.click(screen.getByRole('button', { name: 'Save decision' }));

    expect(await screen.findByText('Enter the decision')).toBeInTheDocument();
    expect(screen.getByText('Describe the context and reasons')).toBeInTheDocument();
    expect(posted()).toBeUndefined();
  });

  it('shows the server refusal and stays open', async () => {
    useApi(403);
    const user = userEvent.setup();
    const { onClose } = renderDialog();

    await screen.findByLabelText(/^Decision/);
    await user.click(screen.getByRole('button', { name: 'Save decision' }));

    expect(await screen.findByText('Couldn’t save the decision')).toBeInTheDocument();
    expect(
      screen.getByText('This message cannot be saved as a decision of the project.'),
    ).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe('an answer after the session ended', () => {
  it.each([
    ['before anyone signs in', false],
    ['after somebody else signed in', true],
  ])('raises no toast %s', async (_name, nextUserSignsIn) => {
    startTestSession();
    useApi();
    const held = holdAnswer(() => HttpResponse.json({ id: 'decision' }, { status: 201 }));
    server.use(http.post(`/api/workspaces/${SLUG}/projects/WEB/decisions`, held.handler));
    const { queryClient } = renderWithApi(
      <SaveDecisionDialog
        workspaceSlug={SLUG}
        projectKey="WEB"
        sourceMessage={MESSAGE}
        isShown
        onClose={vi.fn()}
      />,
    );
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Save decision' }));
    await held.asked;

    await leaveFromAnotherTab({ nextUserSignsIn });
    held.answer();
    await waitFor(() => {
      expect(queryClient.isMutating()).toBe(0);
    });

    expect(toast).not.toHaveBeenCalled();
  });
});
