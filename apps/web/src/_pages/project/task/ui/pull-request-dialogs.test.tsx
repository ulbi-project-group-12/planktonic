import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskPullRequest } from '@/entities/task';
import { server } from '@/shared/api-mocks-node';
import {
  holdAnswer,
  leaveFromAnotherTab,
  renderWithApi,
  startTestSession,
} from '@/shared/lib/testing';
import { toast } from '@/shared/ui/toast';
import { TaskPullRequests } from './task-pull-requests';

vi.mock('@/shared/ui/toast', () => ({ toast: vi.fn() }));

const URL = '/api/workspaces/acme/projects/WEB/tasks/WEB-12/pull-requests';
const ADDRESS = 'https://github.com/acme/web/pull/7';
const LINK = 'Link a pull request';
const UNLINK = 'Unlink pull request #7';

const pullRequest = (change: Partial<TaskPullRequest> = {}): TaskPullRequest => ({
  id: `id-${String(change.number ?? 7)}`,
  number: 7,
  title: 'Sign in',
  url: ADDRESS,
  authorLogin: 'octocat',
  state: 'OPEN',
  ciState: 'SUCCESS',
  reviewState: null,
  reviewRequested: 0,
  source: 'MANUAL',
  drives: false,
  manual: true,
  ...change,
});

const done = () => new HttpResponse(null, { status: 204 });
const refuse = (statusCode: number, code: string) => () =>
  HttpResponse.json({ statusCode, code, message: 'error' }, { status: statusCode });

/** The api with this list; `answer` answers a link and an unlink. */
function open(pullRequests: TaskPullRequest[] = [], canLink = true) {
  const api = {
    list: { pullRequests, canLink } as { pullRequests: TaskPullRequest[]; canLink?: boolean },
    answer: done as () => Response | Promise<Response>,
    reads: 0,
    sent: [] as unknown[],
  };
  server.use(
    http.get(URL, () => {
      api.reads += 1;
      return HttpResponse.json(api.list);
    }),
    http.put(URL, async ({ request }) => {
      api.sent.push(await request.json());
      return api.answer();
    }),
    http.delete(`${URL}/:id`, ({ params }) => {
      api.sent.push(params.id);
      return api.answer();
    }),
  );
  const { queryClient } = renderWithApi(
    <TaskPullRequests workspaceSlug="acme" projectKey="WEB" taskKey="WEB-12" />,
  );
  return Object.assign(api, { queryClient });
}

const button = (name: string) => screen.findByRole('button', { name });
const dialog = () => screen.queryByRole('dialog');
const field = () => screen.getByRole('textbox', { name: 'Pull request address' });
const submit = () => within(dialog()!).getByRole('button', { name: /^(Link|Unlink)$/ });
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 50)));

async function openLinkDialog(text = ADDRESS) {
  await userEvent.click(await button(LINK));
  if (text) await userEvent.type(field(), text);
}

beforeEach(() => {
  startTestSession();
  vi.mocked(toast).mockClear();
});

describe('linking a pull request by hand (UL-334)', () => {
  it('sends the address once, shows the new list and gives the focus back', async () => {
    const api = open();
    await openLinkDialog(`  ${ADDRESS} `);
    expect(field()).toBeRequired();
    api.list.pullRequests = [pullRequest()];
    await userEvent.keyboard('{Enter}');
    expect(await screen.findByRole('link', { name: /Sign in/ })).toBeInTheDocument();
    expect(api.sent).toEqual([{ url: ADDRESS }]);
    expect(dialog()).not.toBeInTheDocument();
    expect(await button(LINK)).toHaveFocus();
    expect(toast).toHaveBeenCalledExactlyOnceWith({
      palette: 'success',
      title: 'The pull request is linked to WEB-12.',
    });
    expect(screen.getByRole('listitem')).toHaveTextContent(
      'Linked by hand. It doesn’t move the task.',
    );
    // The next one starts empty.
    await userEvent.click(await button(LINK));
    expect(field()).toHaveValue('');
  });

  it('sends one request for two quick presses', async () => {
    const api = open();
    const held = holdAnswer(done);
    api.answer = held.handler;
    await openLinkDialog();
    const form = field().closest('form')!;
    act(() => {
      fireEvent.submit(form);
      fireEvent.submit(form);
    });
    await held.asked;
    fireEvent.submit(form);
    await settle();
    expect(submit()).toBeDisabled();
    held.answer();
    await waitFor(() => {
      expect(dialog()).not.toBeInTheDocument();
    });
    expect(api.sent).toHaveLength(1);
  });

  it.each([
    ['nothing', ''],
    ['too much', `https://github.com/${'a'.repeat(490)}`],
  ])('refuses %s without a request and says why', async (_, text) => {
    const api = open();
    await openLinkDialog('');
    if (text) fireEvent.change(field(), { target: { value: text } });
    await userEvent.keyboard('{Enter}');
    expect(await screen.findByText(/^This is not the address of a pull request/)).toHaveAttribute(
      'role',
      'alert',
    );
    expect(field()).toHaveValue(text);
    expect(api.sent).toEqual([]);
  });

  it.each<[string, () => Response, RegExp, boolean]>([
    [
      'an address',
      refuse(400, 'github.pull_request_other_repo'),
      /not in the repository connected/,
      false,
    ],
    [
      'an unknown number',
      refuse(404, 'github.pull_request_not_found'),
      /no pull request with this/,
      true,
    ],
    ['a lost right', refuse(409, 'github.not_connected'), /No repository is connected/, true],
    ['a failure of GitHub', refuse(502, 'github.upstream_failed'), /GitHub did not answer/, true],
    ['a lost connection', () => HttpResponse.error(), /./, true],
  ])(
    'keeps the text after %s, reads the error aloud and can try again',
    async (_, answer, says, reads) => {
      const api = open();
      api.answer = answer;
      await openLinkDialog();
      const before = api.reads;
      const slot = within(dialog()!).getByRole('alert');
      expect(slot).toBeEmptyDOMElement();
      // The height is the contract: the buttons below stay where they are.
      expect(slot).toHaveClass('h-12');
      await userEvent.click(submit());
      await waitFor(() => {
        expect(slot).toHaveTextContent(says);
      });
      expect(slot).toBeInTheDocument();
      expect(field()).toHaveValue(ADDRESS);
      expect(field()).toHaveFocus();
      expect(field()).toBeInvalid();
      expect(field().getAttribute('aria-describedby')).toContain(slot.id);
      await settle();
      expect(api.reads - before).toBe(reads ? 1 : 0);
      expect(toast).not.toHaveBeenCalled();

      api.answer = done;
      await userEvent.click(submit());
      await waitFor(() => {
        expect(dialog()).not.toBeInTheDocument();
      });
    },
  );

  it('tells a failure in a toast when the dialog was closed meanwhile', async () => {
    const api = open();
    const held = holdAnswer(refuse(502, 'github.upstream_failed'));
    api.answer = held.handler;
    await openLinkDialog();
    await userEvent.click(submit());
    await held.asked;
    await userEvent.keyboard('{Escape}');
    expect(await button(LINK)).toHaveFocus();
    held.answer();
    await waitFor(() => {
      expect(toast).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ palette: 'danger' }) as unknown,
      );
    });
  });

  it.each([
    ['success', done],
    ['failure', refuse(502, 'github.upstream_failed')],
  ])('leaves a dialog opened since alone with a late %s', async (_, answer) => {
    const api = open();
    const held = holdAnswer(answer);
    api.answer = held.handler;
    await openLinkDialog();
    await userEvent.click(submit());
    await held.asked;
    await userEvent.keyboard('{Escape}');
    const next = 'https://github.com/acme/web/pull/8';
    await openLinkDialog(next);
    held.answer();
    await waitFor(() => {
      expect(toast).toHaveBeenCalledOnce();
    });
    await settle();
    expect(field()).toHaveValue(next);
    expect(within(dialog()!).getByRole('alert')).toBeEmptyDOMElement();
    expect(submit()).toBeEnabled();
  });

  it('says and reads nothing once the session has ended', async () => {
    const api = open();
    const held = holdAnswer(done);
    api.answer = held.handler;
    await openLinkDialog();
    await userEvent.click(submit());
    await held.asked;
    const before = api.reads;
    await act(() => leaveFromAnotherTab());
    held.answer();
    await settle();
    expect(toast).not.toHaveBeenCalled();
    expect(api.reads).toBe(before);
  });

  it.each([false, undefined])('offers nothing when the server says %s', async (canLink) => {
    const api = open([pullRequest()]);
    api.list.canLink = canLink;
    await screen.findByRole('link', { name: /Sign in/ });
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  // jsdom lays nothing out: the classes are the contract here.
  it('keeps the heading as high with and without the button', async () => {
    open();
    const row = screen.getByRole('heading', { name: 'Pull requests' }).parentElement;
    expect(row).toHaveClass('h-9');
    expect(row).toContainElement(await button(LINK));
    expect(row).toHaveClass('h-9');
  });
});

describe('taking a link by hand back (UL-334)', () => {
  it('is offered only for a link made by hand', async () => {
    open([
      pullRequest(),
      pullRequest({ number: 8, title: 'By text', source: 'BODY', manual: false }),
      pullRequest({ number: 9, title: 'Both', source: 'TITLE', drives: true }),
    ]);
    await button(UNLINK);
    expect(screen.getByRole('button', { name: 'Unlink pull request #9' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Unlink pull request #8' })).toBeNull();
    const [, byText, both] = screen.getAllByRole('listitem');
    expect(byText).toHaveTextContent('Only mentions the task');
    expect(both).toHaveTextContent('Also linked by hand.');
  });

  it('asks first, then moves the focus from the button that is gone', async () => {
    const api = open([pullRequest()]);
    await userEvent.click(await button(UNLINK));
    expect(dialog()).toHaveTextContent('#7 Sign in');
    await userEvent.click(within(dialog()!).getByRole('button', { name: 'Cancel' }));
    expect(await button(UNLINK)).toHaveFocus();
    expect(api.sent).toEqual([]);

    await userEvent.click(await button(UNLINK));
    api.list.pullRequests = [];
    await userEvent.dblClick(submit());
    await waitFor(() => {
      expect(screen.queryByRole('listitem')).not.toBeInTheDocument();
    });
    expect(api.sent).toEqual(['id-7']);
    expect(await button(LINK)).toHaveFocus();
    expect(toast).toHaveBeenCalledOnce();
  });

  it('keeps the dialog open with the error', async () => {
    const api = open([pullRequest()]);
    api.answer = refuse(403, 'task.write_forbidden');
    await userEvent.click(await button(UNLINK));
    await userEvent.click(submit());
    await waitFor(() => {
      expect(within(dialog()!).getByRole('alert')).not.toBeEmptyDOMElement();
    });
    expect(submit()).toHaveFocus();
  });

  it('leaves the dialog of another one alone with a late answer', async () => {
    const api = open([pullRequest(), pullRequest({ number: 8, title: 'Other' })]);
    const held = holdAnswer(done);
    api.answer = held.handler;
    await userEvent.click(await button(UNLINK));
    await userEvent.click(submit());
    await held.asked;
    await userEvent.keyboard('{Escape}');
    await userEvent.click(await button('Unlink pull request #8'));
    held.answer();
    await waitFor(() => {
      expect(toast).toHaveBeenCalledOnce();
    });
    await settle();
    expect(dialog()).toHaveTextContent('#8 Other');
  });

  it('opens for another one without the error of the last, whose link went meanwhile', async () => {
    const other = pullRequest({ number: 8, title: 'Other' });
    const api = open([pullRequest(), other]);
    api.answer = refuse(403, 'task.write_forbidden');
    await userEvent.click(await button(UNLINK));
    await userEvent.click(submit());
    await waitFor(() => {
      expect(within(dialog()!).getByRole('alert')).not.toBeEmptyDOMElement();
    });
    api.list.pullRequests = [other];
    await act(() => api.queryClient.invalidateQueries());
    await waitFor(() => {
      expect(dialog()).not.toBeInTheDocument();
    });
    await userEvent.click(await button('Unlink pull request #8'));
    expect(within(dialog()!).getByRole('alert')).toBeEmptyDOMElement();
  });

  it('closes when somebody else has taken the link back, and stays closed', async () => {
    const api = open([pullRequest()]);
    await userEvent.click(await button(UNLINK));
    api.list.pullRequests = [];
    await act(() => api.queryClient.invalidateQueries());
    await waitFor(() => {
      expect(dialog()).not.toBeInTheDocument();
    });
    expect(await button(LINK)).toHaveFocus();
    api.list.pullRequests = [pullRequest()];
    await act(() => api.queryClient.invalidateQueries());
    await button(UNLINK);
    expect(dialog()).not.toBeInTheDocument();
  });
});
