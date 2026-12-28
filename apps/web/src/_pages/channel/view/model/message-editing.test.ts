import { act, waitFor } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { createElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MessageResponse } from '@app/contracts';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi } from '@/shared/lib/testing';
import { resetComposerDrafts } from './composer-drafts';
import { type MessageEditing, useMessageEditing } from './message-editing';
import { fetchLatestMessage, messagesQueryKey } from './messages';

vi.mock('./messages', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./messages')>()),
  fetchLatestMessage: vi.fn(),
}));

const CHANNEL = '00000000-0000-7000-8000-000000000001';
const OTHER_CHANNEL = '00000000-0000-7000-8000-000000000002';

function message(channelId: string, n: number, overrides: Partial<MessageResponse> = {}) {
  return {
    id: `10000000-0000-7000-8000-00000000000${String(n)}`,
    seq: String(n),
    channelId,
    authorId: '00000000-0000-7000-8000-000000000003',
    clientMsgId: `20000000-0000-7000-8000-00000000000${String(n)}`,
    body: 'before',
    createdAt: '2026-11-18T10:00:00.000Z',
    version: 1,
    editedAt: null,
    deletedAt: null,
    deletedByModerator: false,
    ...overrides,
  } satisfies MessageResponse;
}

const MESSAGE = message(CHANNEL, 1);

const conflict = () =>
  HttpResponse.json(
    { statusCode: 409, code: 'message.version_conflict', message: 'Conflict', error: 'Conflict' },
    { status: 409 },
  );

const notFound = () =>
  HttpResponse.json(
    { statusCode: 404, code: 'message.not_found', message: 'Not found', error: 'Not Found' },
    { status: 404 },
  );

function deferred<T>() {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const ANN = '00000000-0000-7000-8000-0000000000aa';

let editing: MessageEditing | undefined;
function Probe({ channelId }: { channelId: string }) {
  editing = useMessageEditing(channelId, (id) => (id === ANN ? 'Ann' : undefined));
  return null;
}

describe('useMessageEditing', () => {
  beforeEach(() => {
    resetComposerDrafts();
  });

  it('shows mentions as names, in a newer version too, and saves them as mentions (UL-841)', async () => {
    const token = `<@${ANN}>`;
    const bodies: unknown[] = [];
    vi.mocked(fetchLatestMessage)
      .mockReset()
      .mockResolvedValue({ ...MESSAGE, body: `${token} newer`, version: 2 });
    server.use(
      http.patch(`*/api/channels/${CHANNEL}/messages/${MESSAGE.id}`, async ({ request }) => {
        bodies.push(await request.json());
        return conflict();
      }),
    );
    renderWithApi(createElement(Probe, { channelId: CHANNEL }));

    act(() => {
      editing?.start({ ...MESSAGE, body: `hi ${token}`, version: 1 });
    });
    expect(editing?.draft?.text).toBe('hi @Ann');
    act(() => {
      editing?.setText('hello @Ann');
    });
    expect(editing?.bodyLength).toBe(`hello ${token}`.length);
    act(() => {
      editing?.save();
    });

    await waitFor(() => {
      expect(editing?.draft?.latest).toEqual({ body: '@Ann newer', version: 2 });
    });
    expect(bodies).toEqual([{ body: `hello ${token}`, version: 1 }]);
  });

  it('sends one save for two clicks in one frame', async () => {
    let saves = 0;
    server.use(
      http.patch(`*/api/channels/${CHANNEL}/messages/${MESSAGE.id}`, () => {
        saves += 1;
        return HttpResponse.json({ ...MESSAGE, version: 2 });
      }),
    );
    renderWithApi(createElement(Probe, { channelId: CHANNEL }));
    act(() => {
      editing?.start(MESSAGE);
    });
    act(() => {
      editing?.save();
      editing?.save();
    });

    await waitFor(() => {
      expect(editing?.draft).toBeNull();
    });
    expect(saves).toBe(1);
  });

  it('never replaces an open edit with another one', () => {
    renderWithApi(createElement(Probe, { channelId: CHANNEL }));
    act(() => {
      editing?.start(MESSAGE);
    });
    act(() => {
      editing?.setText('typed');
    });
    act(() => {
      editing?.start(message(CHANNEL, 2));
    });

    expect(editing?.draft).toMatchObject({ messageId: MESSAGE.id, text: 'typed' });
  });

  it('is not closed by the late deletion of another message', () => {
    renderWithApi(createElement(Probe, { channelId: CHANNEL }));
    act(() => {
      editing?.start(MESSAGE);
    });
    act(() => {
      editing?.closeDeleted(message(CHANNEL, 2).id);
    });
    expect(editing?.draft?.messageId).toBe(MESSAGE.id);
    act(() => {
      editing?.closeDeleted(MESSAGE.id);
    });
    expect(editing?.draft).toBeNull();
  });

  it('keeps a name typed by hand as text once its mention was deleted', () => {
    renderWithApi(createElement(Probe, { channelId: CHANNEL }));
    const type = (text: string) => {
      act(() => {
        editing?.setText(text);
      });
    };
    act(() => {
      editing?.start({ ...MESSAGE, body: `hi <@${ANN}>` });
    });
    type('hi ');
    type('hi @Ann');

    expect(editing?.bodyLength).toBe('hi @Ann'.length);
  });

  it('keeps the newest stored version when reads of it answer out of order', async () => {
    // The first read answers with version 2 after the second one answered with version 3.
    const first = deferred<MessageResponse | null>();
    const second = deferred<MessageResponse | null>();
    vi.mocked(fetchLatestMessage)
      .mockReset()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    server.use(http.patch(`*/api/channels/${CHANNEL}/messages/${MESSAGE.id}`, conflict));
    renderWithApi(createElement(Probe, { channelId: CHANNEL }));

    act(() => {
      editing?.start(MESSAGE);
    });
    act(() => {
      editing?.save();
    });
    await waitFor(() => {
      expect(fetchLatestMessage).toHaveBeenCalledTimes(1);
    });
    act(() => {
      editing?.save();
    });
    await waitFor(() => {
      expect(fetchLatestMessage).toHaveBeenCalledTimes(2);
    });

    await act(async () => {
      second.resolve({ ...MESSAGE, body: 'third', version: 3 });
      await second.promise;
    });
    expect(editing?.draft?.latest).toEqual({ body: 'third', version: 3 });

    // The hook subscribed to the first read before this test awaits it, so once the await returns
    // inside `act`, the late answer has been handled and its state update flushed.
    await act(async () => {
      first.resolve({ ...MESSAGE, body: 'second', version: 2 });
      await first.promise;
    });
    expect(editing?.draft?.latest).toEqual({ body: 'third', version: 3 });
    expect(editing?.draft?.latestStatus).toBe('idle');
    // Reading never moves the base version: only saving over the latest does.
    expect(editing?.draft?.version).toBe(1);
  });

  it.each(['first', 'second'] as const)(
    'applies each pending save to its own session when the %s one answers first',
    async (answersFirst) => {
      vi.mocked(fetchLatestMessage).mockReset().mockResolvedValue(null);
      const a = MESSAGE;
      const b = message(OTHER_CHANNEL, 2);
      const gates = { [a.id]: deferred<undefined>(), [b.id]: deferred<undefined>() };
      server.use(
        http.patch<{ messageId: string }>(
          '*/api/channels/:channelId/messages/:messageId',
          async ({ params }) => {
            await gates[params.messageId]?.promise;
            const saved = params.messageId === a.id ? a : b;
            return HttpResponse.json({ ...saved, body: 'saved', version: 2 });
          },
        ),
      );
      const view = renderWithApi(createElement(Probe, { channelId: CHANNEL }));

      // A save is pending in the first channel when the user opens the second and saves there.
      act(() => {
        editing?.start(a);
      });
      act(() => {
        editing?.save();
      });
      view.rerender(createElement(Probe, { channelId: OTHER_CHANNEL }));
      expect(editing?.draft).toBeNull();
      act(() => {
        editing?.start(b);
      });
      act(() => {
        editing?.setText('typed in b');
      });
      act(() => {
        editing?.save();
      });

      const [early, late] = answersFirst === 'first' ? [a, b] : [b, a];
      await act(async () => {
        gates[early.id]?.resolve(undefined);
        await waitFor(() => {
          expect(view.queryClient.isMutating()).toBe(1);
        });
      });
      // The first channel's answer never closes the second channel's draft.
      expect(editing?.draft?.messageId).toBe(early === a ? b.id : undefined);
      if (early === a) expect(editing?.draft?.text).toBe('typed in b');

      await act(async () => {
        gates[late.id]?.resolve(undefined);
        await waitFor(() => {
          expect(view.queryClient.isMutating()).toBe(0);
        });
      });
      expect(editing?.draft).toBeNull();
    },
  );

  it('is not closed by an older answer with its text once a newer version is known', async () => {
    const first = deferred<MessageResponse | null>();
    vi.mocked(fetchLatestMessage)
      .mockReset()
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce({ ...MESSAGE, body: 'third', version: 3 });
    server.use(http.patch(`*/api/channels/${CHANNEL}/messages/${MESSAGE.id}`, conflict));
    renderWithApi(createElement(Probe, { channelId: CHANNEL }));
    act(() => {
      editing?.start(MESSAGE);
    });
    act(() => {
      editing?.setText('mine');
    });
    act(() => {
      editing?.save();
    });
    await waitFor(() => {
      expect(fetchLatestMessage).toHaveBeenCalledTimes(1);
    });
    act(() => {
      editing?.save();
    });
    await waitFor(() => {
      expect(editing?.draft?.latest?.version).toBe(3);
    });
    await act(async () => {
      first.resolve({ ...MESSAGE, body: 'mine', version: 2 });
      await first.promise;
    });

    expect(editing?.draft).toMatchObject({ text: 'mine', latest: { body: 'third', version: 3 } });
  });

  it.each(['another text', 'a deletion'])(
    'goes by a newer version that an event brought during the read: %s',
    async (event) => {
      const read = deferred<MessageResponse | null>();
      vi.mocked(fetchLatestMessage).mockReset().mockReturnValueOnce(read.promise);
      server.use(http.patch(`*/api/channels/${CHANNEL}/messages/${MESSAGE.id}`, conflict));
      const { queryClient } = renderWithApi(createElement(Probe, { channelId: CHANNEL }));
      act(() => {
        editing?.start(MESSAGE);
      });
      act(() => {
        editing?.setText('mine');
      });
      act(() => {
        editing?.save();
      });
      await waitFor(() => {
        expect(fetchLatestMessage).toHaveBeenCalledTimes(1);
      });
      const newest =
        event === 'a deletion'
          ? { ...MESSAGE, body: '', version: 3, deletedAt: MESSAGE.createdAt }
          : { ...MESSAGE, body: 'third', version: 3 };
      queryClient.setQueryData(messagesQueryKey(CHANNEL), {
        pages: [{ messages: [newest], hasMore: false }],
        pageParams: [null],
      });
      await act(async () => {
        read.resolve({ ...MESSAGE, body: 'mine', version: 2 });
        await read.promise;
      });

      if (event === 'a deletion') expect(editing?.draft).toBeNull();
      else expect(editing?.draft?.latest).toEqual({ body: 'third', version: 3 });
    },
  );

  it('closes the draft and refreshes the feed when the message was deleted elsewhere (404)', async () => {
    vi.mocked(fetchLatestMessage).mockReset();
    server.use(http.patch(`*/api/channels/${CHANNEL}/messages/${MESSAGE.id}`, notFound));
    const { queryClient } = renderWithApi(createElement(Probe, { channelId: CHANNEL }));
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');

    act(() => {
      editing?.start(MESSAGE);
    });
    act(() => {
      editing?.save();
    });

    await waitFor(() => {
      expect(editing?.draft).toBeNull();
    });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: messagesQueryKey(CHANNEL) });
    expect(fetchLatestMessage).not.toHaveBeenCalled();
  });

  it('closes the draft and refreshes the feed when the version read after a 409 finds it deleted', async () => {
    vi.mocked(fetchLatestMessage).mockReset().mockResolvedValue(null);
    server.use(http.patch(`*/api/channels/${CHANNEL}/messages/${MESSAGE.id}`, conflict));
    const { queryClient } = renderWithApi(createElement(Probe, { channelId: CHANNEL }));
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');

    act(() => {
      editing?.start(MESSAGE);
    });
    act(() => {
      editing?.save();
    });

    await waitFor(() => {
      expect(editing?.draft).toBeNull();
    });
    expect(fetchLatestMessage).toHaveBeenCalledWith(CHANNEL, MESSAGE.id, MESSAGE.seq);
    expect(invalidate).toHaveBeenCalledWith({ queryKey: messagesQueryKey(CHANNEL) });
  });

  it("keeps another channel's latest-version read current when a late conflict arrives", async () => {
    const a = MESSAGE;
    const b = message(OTHER_CHANNEL, 2);
    const readOfB = deferred<MessageResponse | null>();
    vi.mocked(fetchLatestMessage)
      .mockReset()
      .mockImplementation((_channelId, messageId) =>
        messageId === b.id ? readOfB.promise : Promise.resolve({ ...a, version: 2 }),
      );
    const gateA = deferred<undefined>();
    server.use(
      http.patch<{ messageId: string }>(
        '*/api/channels/:channelId/messages/:messageId',
        async ({ params }) => {
          if (params.messageId === a.id) await gateA.promise;
          return conflict();
        },
      ),
    );
    const view = renderWithApi(createElement(Probe, { channelId: CHANNEL }));

    // The save in the first channel is still pending when the user edits in the second one.
    act(() => {
      editing?.start(a);
    });
    act(() => {
      editing?.save();
    });
    view.rerender(createElement(Probe, { channelId: OTHER_CHANNEL }));
    act(() => {
      editing?.start(b);
    });
    act(() => {
      editing?.save();
    });
    await waitFor(() => {
      expect(fetchLatestMessage).toHaveBeenCalledWith(OTHER_CHANNEL, b.id, b.seq);
    });
    expect(editing?.draft?.latestStatus).toBe('loading');

    // The first channel's conflict arrives late and starts a read for its own session.
    await act(async () => {
      gateA.resolve(undefined);
      await waitFor(() => {
        expect(fetchLatestMessage).toHaveBeenCalledWith(CHANNEL, a.id, a.seq);
      });
    });

    await act(async () => {
      readOfB.resolve({ ...b, body: 'newer', version: 2 });
      await readOfB.promise;
    });
    expect(editing?.draft?.messageId).toBe(b.id);
    expect(editing?.draft?.latest).toEqual({ body: 'newer', version: 2 });
    expect(editing?.draft?.latestStatus).toBe('idle');
  });
});
