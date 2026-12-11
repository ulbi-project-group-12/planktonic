import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { beforeEach, describe, expect, it } from 'vitest';
import type { ScheduledMessageResponse } from '@app/contracts';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi } from '@/shared/lib/testing';
import { resetComposerDrafts } from '../model/composer-drafts';
import { MessageComposer } from './message-composer';
import { ScheduledMessagesPanel } from './scheduled-messages-panel';

const CHANNEL = '00000000-0000-7000-8000-000000000001';

function scheduled(overrides: Partial<ScheduledMessageResponse> = {}): ScheduledMessageResponse {
  return {
    id: '019a8f00-0000-7000-8000-0000000000aa',
    channelId: CHANNEL,
    clientMsgId: '019a8f00-0000-7000-8000-000000000004',
    body: 'good morning',
    sendAt: '2099-12-11T06:00:00.000Z',
    status: 'pending',
    failureCode: null,
    createdAt: '2026-12-10T18:00:00.000Z',
    ...overrides,
  };
}

beforeEach(() => {
  resetComposerDrafts();
});

describe('scheduling from the composer', () => {
  it('schedules the draft for a ready-made time and clears it', async () => {
    const posts: { body: string; sendAt: string; clientMsgId: string }[] = [];
    server.use(
      http.post(`*/api/channels/${CHANNEL}/scheduled-messages`, async ({ request }) => {
        const body = (await request.json()) as (typeof posts)[number];
        posts.push(body);
        return HttpResponse.json(scheduled({ body: body.body, sendAt: body.sendAt }), {
          status: 201,
        });
      }),
    );
    const user = userEvent.setup();
    renderWithApi(<MessageComposer channelId={CHANNEL} channelName="general" isArchived={false} />);

    const textarea = screen.getByLabelText('Message');
    await user.type(textarea, 'Hello later');
    await user.click(screen.getByRole('button', { name: 'Schedule message' }));
    await user.click(await screen.findByRole('menuitem', { name: /Tomorrow at 9:00/ }));

    await waitFor(() => {
      expect(posts).toHaveLength(1);
      expect(textarea).toHaveValue('');
    });
    const expected = new Date();
    expected.setDate(expected.getDate() + 1);
    expected.setHours(9, 0, 0, 0);
    expect(posts[0]).toMatchObject({ body: 'Hello later', sendAt: expected.toISOString() });
  });

  it('keeps the draft when the server refuses', async () => {
    server.use(
      http.post(`*/api/channels/${CHANNEL}/scheduled-messages`, () =>
        HttpResponse.json(
          {
            statusCode: 403,
            code: 'message.send_forbidden',
            message: 'Message sending forbidden',
            error: 'Forbidden',
          },
          { status: 403 },
        ),
      ),
    );
    const user = userEvent.setup();
    renderWithApi(<MessageComposer channelId={CHANNEL} channelName="general" isArchived={false} />);

    const textarea = screen.getByLabelText('Message');
    await user.type(textarea, 'Hello later');
    await user.click(screen.getByRole('button', { name: 'Schedule message' }));
    await user.click(await screen.findByRole('menuitem', { name: /In 1 hour/ }));

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Schedule message' })).toBeEnabled();
    });
    expect(textarea).toHaveValue('Hello later');
  });

  it('offers no scheduling for an empty draft', () => {
    renderWithApi(<MessageComposer channelId={CHANNEL} channelName="general" isArchived={false} />);
    expect(screen.getByRole('button', { name: 'Schedule message' })).toBeDisabled();
  });

  it('offers no scheduling in a thread reply: a scheduled message is a channel message', () => {
    renderWithApi(
      <MessageComposer
        channelId={CHANNEL}
        channelName="general"
        isArchived={false}
        draftKey={`thread:${CHANNEL}`}
        onSubmitMessage={() => undefined}
      />,
    );
    expect(screen.queryByRole('button', { name: 'Schedule message' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Send' })).toBeInTheDocument();
  });
});

describe('ScheduledMessagesPanel', () => {
  it('stays hidden while nothing is scheduled', async () => {
    server.use(
      http.get('*/api/scheduled-messages', () => HttpResponse.json({ scheduledMessages: [] })),
    );
    const { container } = renderWithApi(<ScheduledMessagesPanel channelId={CHANNEL} />);
    await waitFor(() => {
      expect(container).toBeEmptyDOMElement();
    });
  });

  it('lists them, shows why one failed, and sends one now', async () => {
    let items = [
      scheduled(),
      scheduled({
        id: '019a8f00-0000-7000-8000-0000000000bb',
        body: 'archived meanwhile',
        status: 'failed',
        failureCode: 'message.send_forbidden',
      }),
    ];
    const sent: string[] = [];
    server.use(
      http.get('*/api/scheduled-messages', () => HttpResponse.json({ scheduledMessages: items })),
      http.post<{ id: string }>('*/api/scheduled-messages/:id/send', ({ params }) => {
        sent.push(params.id);
        items = items.filter((item) => item.id !== params.id);
        return HttpResponse.json({}, { status: 201 });
      }),
    );
    const user = userEvent.setup();
    renderWithApi(<ScheduledMessagesPanel channelId={CHANNEL} />);

    await user.click(await screen.findByRole('button', { name: /2 scheduled/ }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('good morning')).toBeInTheDocument();
    expect(within(dialog).getByRole('alert')).toHaveTextContent(/send/i);

    const first = within(dialog).getByText('good morning').closest('li')!;
    await user.click(within(first).getByRole('button', { name: 'Send now' }));

    await waitFor(() => {
      expect(sent).toEqual(['019a8f00-0000-7000-8000-0000000000aa']);
    });
    await waitFor(() => {
      expect(within(dialog).queryByText('good morning')).not.toBeInTheDocument();
    });
  });
});
