import { onlineManager } from '@tanstack/react-query';
import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { server } from '@/shared/api-mocks-node';
import { getDecisionListQueryKey, sessionStore } from '@/shared/api';
import { leaveFromAnotherTab, renderWithApi, startTestSession } from '@/shared/lib/testing';
import { toast } from '@/shared/ui/toast';
import { SupersedeDecisionDialog } from './supersede-decision-dialog';

vi.mock('@/shared/ui/toast', () => ({ toast: vi.fn() }));

// jsdom does not implement scrollIntoView; the window calls it to show a refusal.
(Element.prototype as { scrollIntoView?: () => void }).scrollIntoView ??= () => undefined;

const SLUG = 'team';
const DECISION = {
  id: '0198e99f-5b4d-7b3f-b58f-0e675c876ec1',
  title: 'Use PostgreSQL',
  body: 'We need JSONB.',
};
const url = `/api/workspaces/${SLUG}/projects/WEB/decisions/${DECISION.id}/supersede`;
const LIST_KEY = getDecisionListQueryKey(SLUG, 'WEB');

const created = () =>
  HttpResponse.json({ id: '0198e99f-5b4d-7b3f-b58f-0e675c876ec9' }, { status: 201 });
const refused = (status: number, code: string) => () =>
  HttpResponse.json({ statusCode: status, code, message: code, error: 'Error' }, { status });

/** Answers each request with `respond`, held back until `answer()` when `hold` is set. */
function useApi(respond: () => Response, { hold = false } = {}) {
  const bodies: unknown[] = [];
  let answer: () => void = () => undefined;
  const released = new Promise<void>((resolve) => {
    answer = resolve;
  });
  server.use(
    http.post(url, async ({ request }) => {
      bodies.push(await request.json());
      if (hold) await released;
      return respond();
    }),
  );
  return { bodies, answer };
}

/** Lets user-event move on under fake timers too. */
const advanceTimers = (ms: number) => {
  if (vi.isFakeTimers()) vi.advanceTimersByTime(ms);
};

function renderDialog() {
  const onClose = vi.fn();
  const { queryClient } = renderWithApi(
    <SupersedeDecisionDialog
      workspaceSlug={SLUG}
      projectKey="WEB"
      decision={DECISION}
      onClose={onClose}
    />,
  );
  queryClient.setQueryData(LIST_KEY, []);
  const listIsStale = () => queryClient.getQueryState(LIST_KEY)?.isInvalidated;
  return { onClose, queryClient, listIsStale, user: userEvent.setup({ advanceTimers }) };
}

const reasonField = () => screen.getByLabelText(/^Why the decision changed/);
const submitButton = () => screen.getByRole('button', { name: 'Replace decision' });

describe('SupersedeDecisionDialog', () => {
  beforeEach(() => {
    vi.mocked(toast).mockClear();
    sessionStore.setState({ accessToken: undefined });
  });

  it('starts from the old text, sends the new decision with its reason and closes', async () => {
    const { bodies } = useApi(created);
    const { onClose, listIsStale, user } = renderDialog();

    const title = screen.getByLabelText(/^Decision/);
    expect(title).toHaveValue(DECISION.title);
    expect(screen.getByLabelText(/^Context and reasons/)).toHaveValue(DECISION.body);
    expect(reasonField()).toHaveValue('');
    await user.clear(title);
    await user.type(title, 'Use MySQL');
    await user.type(reasonField(), '  The licence changed ');
    await user.click(submitButton());

    await waitFor(() => {
      expect(onClose).toHaveBeenCalledOnce();
    });
    expect(bodies).toEqual([
      { title: 'Use MySQL', body: DECISION.body, reason: 'The licence changed' },
    ]);
    expect(toast).toHaveBeenCalledWith({ title: 'Decision replaced' });
    expect(listIsStale()).toBe(true);
  });

  it('requires a reason that is not blank', async () => {
    const { bodies } = useApi(created);
    const { user } = renderDialog();

    await user.type(reasonField(), '   ');
    await user.click(submitButton());

    expect(await screen.findByText('Explain why the decision changed')).toBeInTheDocument();
    expect(reasonField()).toHaveAttribute('aria-invalid', 'true');
    expect(bodies).toEqual([]);
  });

  it('names the limits of the fields', async () => {
    const { bodies } = useApi(created);
    const { user } = renderDialog();

    await user.click(reasonField());
    await user.paste('r'.repeat(1_001));
    await user.clear(screen.getByLabelText(/^Decision/));
    await user.click(submitButton());

    expect(
      await screen.findByText('The explanation must be 1000 characters or fewer'),
    ).toBeInTheDocument();
    expect(screen.getByText('Enter the decision')).toBeInTheDocument();
    expect(bodies).toEqual([]);
  });

  it('sends one request on a double click and stays open while it runs', async () => {
    const { bodies, answer } = useApi(created, { hold: true });
    const { onClose, user } = renderDialog();
    await user.type(reasonField(), 'because');

    // Two submits in one tick: the second comes before React can disable the button.
    const form = submitButton().closest('form')!;
    form.requestSubmit();
    form.requestSubmit();
    await waitFor(() => {
      expect(bodies).toHaveLength(1);
    });
    expect(submitButton()).toBeDisabled();
    await user.keyboard('{Escape}');
    expect(onClose).not.toHaveBeenCalled();

    answer();
    await waitFor(() => {
      expect(onClose).toHaveBeenCalledOnce();
    });
    expect(bodies).toHaveLength(1);
  });

  it('locks the fields while the request runs, keeps the focus and opens them after a refusal', async () => {
    const { bodies, answer } = useApi(refused(409, 'decision.already_superseded'), { hold: true });
    const { user } = renderDialog();
    const title = screen.getByLabelText(/^Decision/);
    const fields = [title, screen.getByLabelText(/^Context and reasons/), reasonField()];
    await user.type(reasonField(), 'because');
    await user.type(title, ' 18{Enter}');
    await waitFor(() => {
      expect(bodies).toHaveLength(1);
    });

    for (const field of fields) expect(field).toHaveAttribute('readonly');
    // A success would close the window and drop these letters.
    await user.keyboard('lost');
    expect(title).toHaveFocus();
    expect(title).toHaveValue('Use PostgreSQL 18');

    answer();
    await screen.findByRole('alert');
    for (const field of fields) expect(field).not.toHaveAttribute('readonly');
    expect(reasonField()).toHaveValue('because');
    await user.keyboard('.1');
    expect(title).toHaveValue('Use PostgreSQL 18.1');
  });

  it('keeps the height of the form when a refusal comes and goes', async () => {
    // jsdom has no layout: 600 stands for the height of the form without the message.
    const box = vi
      .spyOn(HTMLFormElement.prototype, 'getBoundingClientRect')
      .mockReturnValue(new DOMRect(0, 0, 560, 600));
    onTestFinished(() => {
      box.mockRestore();
    });
    useApi(refused(409, 'decision.already_superseded'));
    const { onClose, user } = renderDialog();
    const form = submitButton().closest('form')!;
    await user.type(reasonField(), 'because');
    await user.click(submitButton());

    expect(form).toContainElement(await screen.findByRole('alert'));
    expect(form).toHaveStyle({ height: '600px' });

    // The second attempt takes the message away while it waits.
    const { answer } = useApi(created, { hold: true });
    await user.click(submitButton());
    await waitFor(() => {
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });
    expect(form).toHaveStyle({ height: '600px' });
    answer();
    await waitFor(() => {
      expect(onClose).toHaveBeenCalledOnce();
    });
  });

  it.each([
    [
      'somebody was faster',
      refused(409, 'decision.already_superseded'),
      /^This decision has already been replaced\..*your earlier attempt went through: check the list.*Your text is still here/,
    ],
    [
      'the membership has ended',
      refused(403, 'decision.write_forbidden'),
      'You cannot save decisions in this project.',
    ],
    ['the decision is gone', refused(404, 'decision.not_found'), 'Decision not found.'],
    ['the connection is lost', () => HttpResponse.error(), /connection|network/i],
  ])('keeps the typed text and reads the list again when %s', async (_name, respond, text) => {
    const scrolledTo: Element[] = [];
    const scroll = vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(function (
      this: Element,
    ) {
      scrolledTo.push(this);
    });
    onTestFinished(() => {
      scroll.mockRestore();
    });
    useApi(respond);
    const { onClose, listIsStale, user } = renderDialog();
    await user.type(reasonField(), 'A long explanation');
    await user.click(submitButton());

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Couldn’t replace the decision');
    expect(screen.getByText(text)).toBeInTheDocument();
    expect(reasonField()).toHaveValue('A long explanation');
    expect(submitButton()).toBeEnabled();
    // On a phone the message would otherwise stay below the edge of the window.
    expect(scrolledTo.some((element) => element.contains(submitButton()))).toBe(true);
    expect(onClose).not.toHaveBeenCalled();
    expect(toast).not.toHaveBeenCalled();
    expect(listIsStale()).toBe(true);
  });

  it('fails at once without a connection, keeps the text and can be cancelled', async () => {
    useApi(() => HttpResponse.error());
    const { onClose, user } = renderDialog();
    await user.type(reasonField(), 'A long explanation');
    // What the browser's `offline` event does: a mutation of the default mode would now wait.
    onlineManager.setOnline(false);
    onTestFinished(() => {
      onlineManager.setOnline(true);
    });
    await user.click(submitButton());

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Check your internet connection and try again.',
    );
    expect(reasonField()).toHaveValue('A long explanation');
    expect(submitButton()).toBeEnabled();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('gives up on an answer that never comes and keeps the text', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const { bodies, answer } = useApi(created, { hold: true });
    onTestFinished(answer);
    const { onClose, user } = renderDialog();
    await user.type(reasonField(), 'A long explanation');
    await user.click(submitButton());
    await waitFor(() => {
      expect(bodies).toHaveLength(1);
    });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    // The time limit of a request (`REQUEST_TIMEOUT_MS`).
    await act(() => vi.advanceTimersByTimeAsync(30_000));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Check your internet connection and try again.',
    );
    expect(reasonField()).toHaveValue('A long explanation');
    expect(submitButton()).toBeEnabled();
    expect(onClose).not.toHaveBeenCalled();
  });

  describe('an answer after a sign-out in another tab', () => {
    const cases = [
      ['a success, nobody signed in', created, false],
      ['a success, somebody else signed in', created, true],
      ['a refusal, somebody else signed in', refused(409, 'decision.already_superseded'), true],
    ] as const;

    it.each(cases)('is dropped: %s', async (_name, respond, nextUserSignsIn) => {
      startTestSession();
      const { bodies, answer } = useApi(respond, { hold: true });
      const { onClose, queryClient, listIsStale, user } = renderDialog();
      await user.type(reasonField(), 'because');
      await user.click(submitButton());
      await waitFor(() => {
        expect(bodies).toHaveLength(1);
      });

      await leaveFromAnotherTab({ nextUserSignsIn });
      expect(sessionStore.getState().accessToken).not.toBe('first-token');
      answer();
      await waitFor(() => {
        expect(queryClient.isMutating()).toBe(0);
      });
      // The button comes back in the same step in which an answer would have been shown.
      await waitFor(() => {
        expect(submitButton()).toBeEnabled();
      });

      expect(toast).not.toHaveBeenCalled();
      expect(onClose).not.toHaveBeenCalled();
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      expect(listIsStale()).toBe(false);
    });
  });
});
