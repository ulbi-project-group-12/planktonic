import { onlineManager } from '@tanstack/react-query';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { delay, http, HttpResponse } from 'msw';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import type { StandupAnswer, StandupRunDetail } from '@/shared/api';
import { getStandupGetRunQueryKey, refreshAccessToken, signOut } from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import { toast } from '@/shared/ui/toast';
import {
  holdAnswer,
  leaveFromAnotherTab,
  renderWithApi,
  startTestSession,
} from '@/shared/lib/testing';
import { resetAnswerDrafts } from '../model/drafts';
import { StandupDay } from './standup-day';

const slug = 'my-team';
const key = 'WEB';
const done = '019a8f00-0000-7000-8000-000000000201';
const blocked = '019a8f00-0000-7000-8000-000000000202';
const messageId = '019a8f00-0000-7000-8000-000000000601';
const otherMessageId = '019a8f00-0000-7000-8000-000000000602';

// The real toast, watched: what was said is checked at the call, not in a store tests share.
vi.mock('@/shared/ui/toast', { spy: true });

function runUrl(day = '2026-12-10') {
  return `/api/workspaces/${slug}/projects/${key}/standup/runs/${day}`;
}

function answer(text: string, over: Partial<StandupAnswer> = {}): StandupAnswer {
  return {
    runId: '019a8f00-0000-7000-8000-000000000310',
    messageId,
    version: 1,
    editedInThread: false,
    answers: [{ questionId: done, text }],
    createdAt: '2026-12-10T01:00:00.000Z',
    updatedAt: '2026-12-10T01:00:00.000Z',
    ...over,
  };
}

function day(myAnswer: StandupAnswer | null, over: Partial<StandupRunDetail> = {}) {
  return {
    id: '019a8f00-0000-7000-8000-000000000310',
    localDate: '2026-12-10',
    questions: [
      { id: done, text: 'What did you do?' },
      { id: blocked, text: 'What is blocking you?' },
    ],
    channelId: null,
    threadRootId: null,
    answerCount: null,
    createdAt: '2026-12-10T00:00:00.000Z',
    myAnswer,
    canAnswer: true,
    participation: null,
    ...over,
  } satisfies StandupRunDetail;
}

/** The day as the server holds it now: change `state.run` to change what a new read brings. */
function serve(initial: StandupRunDetail) {
  const state = { run: initial, sent: [] as unknown[] };
  server.use(http.get(runUrl(), () => HttpResponse.json(state.run)));
  return state;
}

function accept(state: ReturnType<typeof serve>, saved: StandupAnswer) {
  server.use(
    http.put(`${runUrl()}/answer`, async ({ request }) => {
      state.sent.push(await request.json());
      state.run = { ...state.run, myAnswer: saved };
      return HttpResponse.json(saved);
    }),
  );
}

function show(localDate = '2026-12-10') {
  return renderWithApi(<StandupDay workspaceSlug={slug} projectKey={key} localDate={localDate} />);
}

const field = (name = 'What did you do?') => screen.findByRole('textbox', { name });
const button = (name: string) => screen.getByRole('button', { name });

// The focus of the window is how another tab's change arrives.
function comeBack() {
  window.dispatchEvent(new Event('visibilitychange'));
}

afterEach(() => {
  resetAnswerDrafts();
});

it('sends the filled answers, naming no earlier one', async () => {
  const user = userEvent.setup();
  const state = serve(day(null));
  accept(state, answer('Closed WEB-1'));
  show();

  await user.type(await field(), '  Closed WEB-1 ');
  await user.click(button('Send'));

  expect(await screen.findByRole('button', { name: 'Save changes' })).toBeInTheDocument();
  expect(state.sent).toEqual([
    { answers: [{ questionId: done, text: 'Closed WEB-1' }], base: null },
  ]);
  expect(await field()).toHaveValue('Closed WEB-1');
  expect(screen.queryByRole('button', { name: 'Discard my changes' })).not.toBeInTheDocument();
});

it('keeps the typed text across another day and a remount', async () => {
  const user = userEvent.setup();
  serve(day(null));
  server.use(
    http.get(runUrl('2026-12-09'), () =>
      HttpResponse.json(
        day(null, { id: '019a8f00-0000-7000-8000-000000000309', localDate: '2026-12-09' }),
      ),
    ),
  );
  const first = show();
  await user.type(await field(), 'half a thought');
  first.unmount();

  const other = show('2026-12-09');
  expect(await field()).toHaveValue('');
  other.unmount();

  show();
  expect(await field()).toHaveValue('half a thought');
});

it('asks before the page closes only while something is unsent', async () => {
  const user = userEvent.setup();
  serve(day(null));
  show();
  const leave = () => {
    const event = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(event);
    return event.defaultPrevented;
  };

  await user.type(await field(), 'a');
  expect(leave()).toBe(true);
  await user.clear(await field());
  expect(leave()).toBe(false);
});

it('forgets the drafts when the session ends', async () => {
  const user = userEvent.setup();
  serve(day(null));
  startTestSession();
  const first = show();
  await user.type(await field(), 'mine only');
  first.unmount();

  await leaveFromAnotherTab();

  show();
  expect(await field()).toHaveValue('');
});

it('keeps the text of a failed send and says why', async () => {
  const user = userEvent.setup();
  serve(day(null));
  server.use(http.put(`${runUrl()}/answer`, () => HttpResponse.error()));
  show();

  await user.type(await field(), 'offline text');
  await user.click(button('Send'));

  expect(await screen.findByText('The answer was not sent')).toBeInTheDocument();
  expect(await field()).toHaveValue('offline text');
});

it('fails a send while offline, keeps the text and sends it again', async () => {
  const user = userEvent.setup();
  const state = serve(day(null));
  server.use(http.put(`${runUrl()}/answer`, () => HttpResponse.error()));
  onTestFinished(() => {
    onlineManager.setOnline(true);
  });
  show();
  await user.type(await field(), 'offline text');
  onlineManager.setOnline(false);
  await user.click(button('Send'));

  expect(await screen.findByText('The answer was not sent')).toBeInTheDocument();
  expect(await field()).toHaveValue('offline text');

  onlineManager.setOnline(true);
  accept(state, answer('offline text'));
  await user.click(button('Send'));

  expect(await screen.findByRole('button', { name: 'Save changes' })).toBeInTheDocument();
  expect(state.sent).toEqual([
    { answers: [{ questionId: done, text: 'offline text' }], base: null },
  ]);
});

it('sends once for two clicks', async () => {
  const user = userEvent.setup();
  serve(day(null));
  const gate = hold(() => HttpResponse.json(answer('once')));
  const { queryClient } = show();

  await user.type(await field(), 'once');
  await user.dblClick(button('Send'));
  gate.open();
  await settledMutations(queryClient);

  expect(gate.sent).toBe(1);
});

it('sends nothing for an empty form', async () => {
  const user = userEvent.setup();
  const state = serve(day(null));
  accept(state, answer('never'));
  show();

  await field();
  await user.click(button('Send'));

  expect(await screen.findByText('Answer at least one question.')).toBeInTheDocument();
  expect(state.sent).toEqual([]);
});

it.each([
  ['another tab saved a newer version', answer('from the other tab', { version: 2 })],
  // A new message starts at version 1, like the one the text was typed over.
  [
    'the answer was deleted and written again',
    answer('from the other tab', { messageId: otherMessageId }),
  ],
])('shows the saved answer instead of overwriting it when %s', async (_name, newer) => {
  const user = userEvent.setup();
  const state = serve(day(answer('old')));
  accept(state, answer('mine', { version: 3 }));
  show();
  await user.clear(await field());
  await user.type(await field(), 'mine');

  state.run = day(newer);
  comeBack();

  expect(
    await screen.findByText('Your saved answer changed while you were typing'),
  ).toBeInTheDocument();
  expect(screen.getByText('from the other tab')).toBeInTheDocument();
  expect(await field()).toHaveValue('mine');
  expect(button('Save changes')).toBeDisabled();

  await user.click(button('Keep my text'));
  await user.click(button('Save changes'));

  await waitFor(() => {
    expect(state.sent).toEqual([
      {
        answers: [{ questionId: done, text: 'mine' }],
        base: { messageId: newer.messageId, version: newer.version },
      },
    ]);
  });
});

it('takes the saved answer when the user says so', async () => {
  const user = userEvent.setup();
  const state = serve(day(answer('old')));
  show();
  await user.type(await field(), ' and more');

  state.run = day(answer('newer', { version: 2 }));
  comeBack();
  await user.click(await screen.findByRole('button', { name: 'Use the saved answer' }));

  expect(await field()).toHaveValue('newer');
});

it('reads the day again when the send is refused for a change, and keeps the text', async () => {
  const user = userEvent.setup();
  const state = serve(day(answer('old')));
  server.use(
    http.put(`${runUrl()}/answer`, () => {
      state.run = day(answer('theirs', { version: 2 }));
      return HttpResponse.json(
        { statusCode: 409, code: 'standup.answer_changed', message: 'changed' },
        { status: 409 },
      );
    }),
  );
  show();
  await user.clear(await field());
  await user.type(await field(), 'mine');
  await user.click(button('Save changes'));

  expect(await screen.findByText('theirs')).toBeInTheDocument();
  expect(await field()).toHaveValue('mine');
});

it('warns that sending replaces a text edited in the thread', async () => {
  serve(day(answer('typed in the form', { editedInThread: true, version: 2 })));
  show();

  expect(await field()).toHaveValue('typed in the form');
  expect(screen.getByText(/Your message was edited in the thread/)).toBeInTheDocument();
  expect(button('Replace the edited text')).toBeEnabled();
});

it('offers no form to a reader who may not answer', async () => {
  serve(day(null, { canAnswer: false }));
  show();

  expect(await screen.findByRole('heading', { name: 'Answers' })).toBeInTheDocument();
  expect(screen.queryByRole('heading', { name: 'Your answer' })).not.toBeInTheDocument();
  expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
});

it('leaves unsent text readable when the day stops taking answers', async () => {
  const user = userEvent.setup();
  const state = serve(day(null));
  show();
  await user.type(await field(), 'too late');

  state.run = day(null, { canAnswer: false });
  comeBack();

  expect(await screen.findByText(/This day takes no answer from you/)).toBeInTheDocument();
  expect(await field()).toHaveAttribute('readonly');
  expect(screen.queryByRole('button', { name: 'Send' })).not.toBeInTheDocument();
  await user.click(button('Discard my changes'));
  expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  expect(screen.getByRole('heading', { level: 1 })).toHaveFocus();
});

it('keeps the form when reading the day again fails', async () => {
  const user = userEvent.setup();
  serve(day(null));
  const { queryClient } = show();
  await user.type(await field(), 'still here');

  server.use(http.get(runUrl(), () => HttpResponse.error()));
  comeBack();

  await waitFor(() => {
    expect(
      queryClient
        .getQueryCache()
        .getAll()
        .some((q) => q.state.status === 'error'),
    ).toBe(true);
  });
  expect(await field()).toHaveValue('still here');
});

it('points at an answer that is too long and sends nothing', async () => {
  const user = userEvent.setup();
  const state = serve(day(null));
  accept(state, answer('never'));
  show();

  await user.click(await field('What is blocking you?'));
  await user.paste('x'.repeat(2001));
  await user.click(button('Send'));
  await user.click(button('Send'));

  expect(await field('What is blocking you?')).toHaveAccessibleDescription(
    'Keep an answer within 2000 characters.',
  );
  expect(await field('What is blocking you?')).toHaveFocus();
  expect(state.sent).toEqual([]);
});

/** Holds the PUT until `open()`, then answers with `response`. */
function hold(response: () => Response) {
  const held = holdAnswer(response);
  const gate = { sent: 0, asked: held.asked, open: held.answer };
  server.use(
    http.put(`${runUrl()}/answer`, () => {
      gate.sent += 1;
      return held.handler();
    }),
  );
  return gate;
}

const cachedDay = (queryClient: ReturnType<typeof show>['queryClient']) =>
  queryClient.getQueryData<StandupRunDetail>(getStandupGetRunQueryKey(slug, key, '2026-12-10'));

const refuseDay = () => {
  server.use(
    http.get(runUrl(), () =>
      HttpResponse.json(
        { statusCode: 404, code: 'project.not_found', message: 'Project not found' },
        { status: 404 },
      ),
    ),
  );
};

const settledMutations = (queryClient: ReturnType<typeof show>['queryClient']) =>
  waitFor(() => {
    expect(queryClient.isMutating()).toBe(0);
  });

it.each([
  ['succeeds', () => HttpResponse.json(answer('SECRET OF A'))],
  ['fails', () => HttpResponse.error()],
])('gives the next account nothing of a send that %s late', async (_name, response) => {
  const user = userEvent.setup();
  serve(day(null));
  const gate = hold(response);
  startTestSession();
  const screenOfB = <StandupDay workspaceSlug={slug} projectKey={key} localDate="2026-12-10" />;
  const view = renderWithApi(screenOfB);
  await user.type(await field(), 'SECRET OF A');
  await user.click(button('Send'));
  await gate.asked;
  const [sendOfA] = view.queryClient.getMutationCache().getAll();

  // Signed out in another tab. Then B signs in here and opens the same day.
  view.rerender(<div />);
  await leaveFromAnotherTab({ queryClient: view.queryClient, nextUserSignsIn: true });
  view.rerender(screenOfB);
  await user.type(await field(), 'text of B');
  const cached = () =>
    view.queryClient.getQueryData(getStandupGetRunQueryKey(slug, key, '2026-12-10'));
  const readOfB = cached();
  // No further read answers: one would repair a cache that A's response had written into.
  server.use(http.get(runUrl(), () => delay('infinite')));
  vi.mocked(toast).mockClear();
  gate.open();
  // The mutation left the cache with the client, so it is watched itself.
  await waitFor(() => {
    expect(sendOfA?.state.status).toMatch(/success|error/);
  });

  expect(await field()).toHaveValue('text of B');
  expect(cached()).toEqual(readOfB);
  expect(screen.queryByText('SECRET OF A')).not.toBeInTheDocument();
  expect(screen.queryByText(/while you were typing/)).not.toBeInTheDocument();
  expect(toast).not.toHaveBeenCalled();
});

it('keeps the send of the next account single when the one before ends late', async () => {
  const user = userEvent.setup();
  serve(day(null));
  const gateOfA = hold(() => HttpResponse.json(answer('of A')));
  startTestSession();
  const form = <StandupDay workspaceSlug={slug} projectKey={key} localDate="2026-12-10" />;
  const view = renderWithApi(form);
  await user.type(await field(), 'of A');
  await user.click(button('Send'));
  await gateOfA.asked;
  const [sendOfA] = view.queryClient.getMutationCache().getAll();
  view.rerender(<div />);
  await leaveFromAnotherTab({ queryClient: view.queryClient, nextUserSignsIn: true });
  view.rerender(form);
  const gateOfB = hold(() => HttpResponse.json(answer('of B')));
  await user.type(await field(), 'of B');
  await user.click(button('Send'));
  await gateOfB.asked;

  gateOfA.open();
  await waitFor(() => {
    expect(sendOfA?.state.status).toBe('success');
  });
  fireEvent.submit((await field()).closest('form')!);
  gateOfB.open();
  await settledMutations(view.queryClient);

  expect(gateOfB.sent).toBe(1);
});

it('takes a send through a token refresh', async () => {
  const user = userEvent.setup();
  const state = serve(day(null));
  const gate = hold(() => {
    state.run = day(answer('kept'));
    return HttpResponse.json(answer('kept'));
  });
  startTestSession();
  server.use(
    http.post('*/api/auth/refresh', () => HttpResponse.json({ accessToken: 'second-token' })),
  );
  const { queryClient } = show();
  await user.type(await field(), 'kept');
  await user.click(button('Send'));
  await expect(refreshAccessToken()).resolves.toBe('refreshed');
  gate.open();
  await settledMutations(queryClient);

  expect(await screen.findByRole('button', { name: 'Save changes' })).toBeInTheDocument();
});

it('keeps what is typed while a send is on its way', async () => {
  const user = userEvent.setup();
  serve(day(null));
  const gate = hold(() => HttpResponse.json(answer('one')));
  const { queryClient } = show();
  await user.type(await field(), 'one');
  await user.click(button('Send'));
  await user.type(await field(), ' two');
  gate.open();
  await settledMutations(queryClient);

  expect(await field()).toHaveValue('one two');
  expect(button('Discard my changes')).toBeInTheDocument();
});

it('keeps the old text typed back while a send is on its way', async () => {
  const user = userEvent.setup();
  const state = serve(day(answer('old')));
  const gate = hold(() => {
    state.run = day(answer('oldx', { version: 2 }));
    return HttpResponse.json(answer('oldx', { version: 2 }));
  });
  const { queryClient } = show();
  await user.type(await field(), 'x');
  await user.click(button('Save changes'));
  await user.type(await field(), '{Backspace}');
  gate.open();
  await settledMutations(queryClient);

  expect(await field()).toHaveValue('old');
});

// The server may have stored a send whose response was lost: the text typed back must survive.
it('keeps the text typed back when that send fails', async () => {
  const user = userEvent.setup();
  const state = serve(day(answer('old')));
  const gate = hold(() => {
    state.run = day(answer('oldx', { version: 2 }));
    return HttpResponse.error();
  });
  const { queryClient } = show();
  await user.type(await field(), 'x');
  await user.click(button('Save changes'));
  await user.type(await field(), '{Backspace}');
  gate.open();
  await settledMutations(queryClient);
  comeBack();

  expect(await screen.findByText('oldx')).toBeInTheDocument();
  expect(await field()).toHaveValue('old');
});

it.each([
  ['a first answer', null, 1],
  ['a rewrite', answer('before'), 2],
])('raises no alert of a change while typing during %s', async (_name, before, version) => {
  const user = userEvent.setup();
  const state = serve(day(before));
  const gate = hold(() => {
    state.run = day(answer('one', { version }));
    return HttpResponse.json(answer('one', { version }));
  });
  const { queryClient } = show();
  await user.clear(await field());
  await user.type(await field(), 'one');
  await user.click(button(before ? 'Save changes' : 'Send'));
  await user.type(await field(), ' two');
  // An alert that is gone a moment later has been read out all the same.
  const alerts: string[] = [];
  const observer = new MutationObserver((records) => {
    for (const node of records.flatMap((record) => [...record.addedNodes])) {
      if (node.textContent?.includes('while you were typing')) alerts.push(node.textContent);
    }
  });
  observer.observe(document.body, { subtree: true, childList: true });
  gate.open();
  await settledMutations(queryClient);
  await new Promise((resolve) => setTimeout(resolve, 20));
  observer.disconnect();

  expect(alerts).toEqual([]);
  expect(await field()).toHaveValue('one two');
});

// The read can answer before React Query has told the page about the send's own update.
it.each([0, 5])('keeps no sent answer over a re-read that answers %i ms later', async (ms) => {
  const user = userEvent.setup();
  const state = serve(day(null));
  const gate = hold(() => {
    // Stored and deleted again before the page read the day.
    state.run = day(null);
    return HttpResponse.json(answer('sent'));
  });
  const { queryClient } = show();
  await user.type(await field(), 'sent');
  await user.click(button('Send'));
  server.use(
    http.get(runUrl(), async () => {
      // Even a delay of 0 is a timer, and the page would hear of the send's own update first.
      if (ms > 0) await delay(ms);
      return HttpResponse.json(state.run);
    }),
  );
  gate.open();
  await settledMutations(queryClient);

  await waitFor(() => {
    expect(screen.getByRole('textbox', { name: 'What did you do?' })).toHaveValue('');
  });
  expect(button('Send')).toBeInTheDocument();
});

it('keeps the old text typed back after leaving the day and coming back mid-send', async () => {
  const user = userEvent.setup();
  const state = serve(day(answer('old')));
  const gate = hold(() => {
    state.run = day(answer('oldx', { version: 2 }));
    return HttpResponse.json(answer('oldx', { version: 2 }));
  });
  const first = show();
  const { queryClient } = first;
  await user.type(await field(), 'x');
  await user.click(button('Save changes'));
  first.unmount();

  renderWithApi(<StandupDay workspaceSlug={slug} projectKey={key} localDate="2026-12-10" />, {
    queryClient,
  });
  await user.type(await field(), '{Backspace}');
  gate.open();
  await settledMutations(queryClient);
  await new Promise((resolve) => setTimeout(resolve, 20));

  expect(await field()).toHaveValue('old');
});

it('does not bring back an answer that was sent here and then deleted', async () => {
  const user = userEvent.setup();
  const state = serve(day(null));
  accept(state, answer('sent'));
  show();
  await user.type(await field(), 'sent');
  await user.click(button('Send'));
  await screen.findByRole('button', { name: 'Save changes' });

  state.run = day(null);
  comeBack();

  expect(await screen.findByRole('button', { name: 'Send' })).toBeInTheDocument();
  expect(await field()).toHaveValue('');
});

it('drops the response that arrives while this tab is signing out', async () => {
  const user = userEvent.setup();
  serve(day(null));
  startTestSession();
  const logout = holdAnswer(() => HttpResponse.json({ ok: true }));
  server.use(http.post('*/api/auth/logout', logout.handler));
  const gate = hold(() => HttpResponse.json(answer('of the leaving account')));
  const { queryClient } = show();
  await user.type(await field(), 'of the leaving account');
  await user.click(button('Send'));
  vi.mocked(toast).mockClear();

  const signedOut = signOut();
  gate.open();
  await settledMutations(queryClient);

  expect(toast).not.toHaveBeenCalled();
  expect(
    queryClient.getQueryData<StandupRunDetail>(getStandupGetRunQueryKey(slug, key, '2026-12-10'))
      ?.myAnswer,
  ).toBeNull();
  logout.answer();
  await signedOut;
});

it('reads nothing again for a refusal that arrives after the session ended', async () => {
  const user = userEvent.setup();
  serve(day(null));
  const gate = hold(() =>
    HttpResponse.json(
      { statusCode: 409, code: 'standup.answer_changed', message: 'changed' },
      { status: 409 },
    ),
  );
  startTestSession();
  const { queryClient } = show();
  await user.type(await field(), 'mine');
  await user.click(button('Send'));
  const invalidate = vi.spyOn(queryClient, 'invalidateQueries');

  await leaveFromAnotherTab({ nextUserSignsIn: true });
  gate.open();
  await settledMutations(queryClient);

  expect(invalidate).not.toHaveBeenCalled();
});

it('sends once when the form is submitted twice', async () => {
  const user = userEvent.setup();
  serve(day(null));
  const gate = hold(() => HttpResponse.json(answer('once')));
  const { queryClient } = show();
  await user.type(await field(), 'once');
  const form = (await field()).closest('form');
  fireEvent.submit(form!);
  fireEvent.submit(form!);
  gate.open();
  await settledMutations(queryClient);

  expect(gate.sent).toBe(1);
});

it('forgets a draft that turns out to be saved already', async () => {
  const user = userEvent.setup();
  const state = serve(day(answer('old')));
  server.use(
    http.put(`${runUrl()}/answer`, () => {
      // Stored, but the response is lost on the way back.
      state.run = day(answer('new', { version: 2 }));
      return HttpResponse.error();
    }),
  );
  show();
  await user.clear(await field());
  await user.type(await field(), 'new');
  await user.click(button('Save changes'));
  comeBack();

  await waitFor(() => {
    expect(screen.queryByRole('button', { name: 'Discard my changes' })).not.toBeInTheDocument();
  });
  expect(screen.queryByText(/while you were typing/)).not.toBeInTheDocument();
  expect(screen.queryByText('The answer was not sent')).not.toBeInTheDocument();
});

it('keeps the error and the text when a re-read does not confirm the send', async () => {
  const user = userEvent.setup();
  const state = serve(day(answer('old')));
  server.use(http.put(`${runUrl()}/answer`, () => HttpResponse.error()));
  const { queryClient } = show();
  await user.type(await field(), ' new');
  await user.click(button('Save changes'));
  await screen.findByText('The answer was not sent');
  state.run = day(answer('old'), { answerCount: 7 });
  comeBack();
  await waitFor(() => {
    expect(cachedDay(queryClient)?.answerCount).toBe(7);
  });

  expect(await field()).toHaveValue('old new');
  expect(screen.getByText('The answer was not sent')).toBeInTheDocument();
});

it('marks no field too long after the saved answer is chosen', async () => {
  const user = userEvent.setup();
  const state = serve(day(answer('old')));
  show();
  await user.click(await field());
  await user.paste('x'.repeat(2001));
  await user.click(button('Save changes'));
  expect(await field()).toHaveAccessibleDescription('Keep an answer within 2000 characters.');

  state.run = day(answer('newer', { version: 2 }));
  comeBack();
  await user.click(await screen.findByRole('button', { name: 'Use the saved answer' }));

  expect(await field()).toHaveValue('newer');
  expect(await field()).not.toHaveAccessibleDescription();
});

it.each([
  [
    'a newer version',
    answer('newer', { version: 3 }),
    'Your saved answer changed while you were typing',
  ],
  [
    'a message posted later',
    answer('newer', { messageId: otherMessageId, createdAt: '2026-12-10T02:00:00.000Z' }),
    'Your saved answer changed while you were typing',
  ],
  ['a deletion', null, 'Your saved answer was deleted while you were typing'],
])('lets a late response not replace %s read meanwhile', async (_name, read, alert) => {
  const user = userEvent.setup();
  const state = serve(day(answer('old')));
  const gate = hold(() => HttpResponse.json(answer('old one', { version: 2 })));
  const { queryClient } = show();
  await user.type(await field(), ' one');
  await user.click(button('Save changes'));
  await gate.asked;
  await user.type(await field(), ' two');
  state.run = day(read);
  comeBack();
  await waitFor(() => {
    expect(cachedDay(queryClient)?.myAnswer).toEqual(read);
  });
  // No later read comes to the rescue.
  server.use(http.get(runUrl(), () => HttpResponse.error()));
  gate.open();
  await settledMutations(queryClient);

  expect(await screen.findByText(alert)).toBeInTheDocument();
  expect(cachedDay(queryClient)?.myAnswer).toEqual(read);
  expect(screen.queryByText('old one')).not.toBeInTheDocument();
  expect(await field()).toHaveValue('old one two');
});

it('shows the newer answer when nothing was typed after the send', async () => {
  const user = userEvent.setup();
  const state = serve(day(answer('old')));
  const gate = hold(() => HttpResponse.json(answer('old one', { version: 2 })));
  const { queryClient } = show();
  await user.type(await field(), ' one');
  await user.click(button('Save changes'));
  await gate.asked;
  state.run = day(answer('newer', { version: 3 }));
  comeBack();
  await waitFor(() => {
    expect(cachedDay(queryClient)?.myAnswer?.version).toBe(3);
  });
  server.use(http.get(runUrl(), () => HttpResponse.error()));
  gate.open();
  await settledMutations(queryClient);

  expect(await field()).toHaveValue('newer');
});

it('asks before the rest of a draft goes over the same text posted anew', async () => {
  const user = userEvent.setup();
  const state = serve(day(answer('old')));
  // Deleted and posted again in another tab: the api answers with that message, writing nothing.
  const anew = answer('old one', {
    messageId: otherMessageId,
    createdAt: '2026-12-10T02:00:00.000Z',
  });
  const gate = hold(() => {
    state.run = day(anew);
    return HttpResponse.json(anew);
  });
  const { queryClient } = show();
  await user.type(await field(), ' one');
  await user.click(button('Save changes'));
  await gate.asked;
  await user.type(await field(), ' two');
  gate.open();
  await settledMutations(queryClient);

  expect(
    await screen.findByText('Your saved answer changed while you were typing'),
  ).toBeInTheDocument();
  expect(await field()).toHaveValue('old one two');
  expect(button('Save changes')).toBeDisabled();
});

it('names a thread edit under a draft and keeps the focus in the form', async () => {
  const user = userEvent.setup();
  const state = serve(day(answer('old')));
  show();
  await user.type(await field(), ' mine');
  state.run = day(answer('old', { version: 2, editedInThread: true }));
  comeBack();

  expect(
    await screen.findByText('Your message was edited in the thread while you were typing'),
  ).toBeInTheDocument();
  expect(screen.queryByText('The saved answer')).not.toBeInTheDocument();
  await user.click(button('Keep my text'));
  expect(await field()).toHaveFocus();
  await user.click(button('Discard my changes'));
  expect(await field()).toHaveFocus();
  expect(await field()).toHaveValue('old');
});

it('tells about a send that fails after the day was left', async () => {
  const user = userEvent.setup();
  serve(day(null));
  const gate = hold(() => HttpResponse.error());
  const view = show();
  await user.type(await field(), 'unsent');
  await user.click(button('Send'));
  view.unmount();
  vi.mocked(toast).mockClear();
  gate.open();

  await waitFor(() => {
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({
        title: expect.stringMatching(
          /The standup answer for .*December 10, 2026 was not sent/,
        ) as string,
      }),
    );
  });
});

it('leaves only unsent text readable when access to the day is lost', async () => {
  const user = userEvent.setup();
  serve(
    day(
      answer('saved earlier', {
        answers: [
          { questionId: done, text: 'saved earlier' },
          { questionId: blocked, text: 'nothing' },
        ],
      }),
    ),
  );
  show();
  await user.clear(await field('What is blocking you?'));
  await user.type(await field('What is blocking you?'), 'copy me');

  refuseDay();
  comeBack();

  expect(await screen.findByText('Project not found')).toBeInTheDocument();
  expect(await field('Answer 2')).toHaveValue('copy me');
  expect(await field('Answer 2')).toHaveAttribute('readonly');
  expect(screen.getAllByRole('textbox')).toHaveLength(1);
  expect(screen.getByRole('main')).not.toHaveTextContent(
    /saved earlier|What did you do|What is blocking|December/,
  );
  await user.click(button('Discard my changes'));
  expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Back to the standup' })).toHaveFocus();
});

it('shows the unsent text of no other day when a day is refused', async () => {
  const user = userEvent.setup();
  serve(day(null));
  server.use(http.get(runUrl('2026-12-09'), () => HttpResponse.json(null, { status: 404 })));
  const { rerender } = show();
  await user.type(await field(), 'of the 10th');

  rerender(<StandupDay workspaceSlug={slug} projectKey={key} localDate="2026-12-09" />);

  expect(await screen.findByText('No standup on this day')).toBeInTheDocument();
  expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
});

it('shows no field after lost access when the draft only repeats the saved answers', async () => {
  const user = userEvent.setup();
  const state = serve(
    day(
      answer('first', {
        answers: [
          { questionId: done, text: 'first' },
          { questionId: blocked, text: 'second' },
        ],
      }),
    ),
  );
  show();
  // One field is typed to what another tab saves; the other still says what was saved before.
  await user.type(await field(), ' more');
  state.run = day(
    answer('first more', {
      version: 2,
      answers: [
        { questionId: done, text: 'first more' },
        { questionId: blocked, text: 'changed' },
      ],
    }),
  );
  comeBack();
  await screen.findByText('Your saved answer changed while you were typing');

  refuseDay();
  comeBack();

  expect(await screen.findByText('Project not found')).toBeInTheDocument();
  expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
});

it('keeps a refusal of the day through a late response and a lost connection', async () => {
  const user = userEvent.setup();
  serve(day(null));
  const gate = hold(() => HttpResponse.json(answer('sent')));
  const { queryClient } = show();
  await user.type(await field(), 'sent');
  await user.click(button('Send'));
  await gate.asked;
  refuseDay();
  comeBack();
  await screen.findByText('Project not found');

  let reads = 0;
  server.use(
    http.get(runUrl(), () => {
      reads += 1;
      return HttpResponse.error();
    }),
  );
  gate.open();
  await settledMutations(queryClient);
  await waitFor(() => {
    expect(reads).toBe(1);
    expect(queryClient.isFetching()).toBe(0);
  });

  expect(screen.getByText('Project not found')).toBeInTheDocument();
  expect(screen.queryByText('What did you do?')).not.toBeInTheDocument();
  expect(cachedDay(queryClient)?.myAnswer).toBeNull();
});

it('shows the day again once a read succeeds after a refusal', async () => {
  serve(day(null));
  show();
  await field();
  refuseDay();
  comeBack();
  await screen.findByText('Project not found');

  serve(day(null));
  comeBack();

  expect(await field()).toBeInTheDocument();
});
