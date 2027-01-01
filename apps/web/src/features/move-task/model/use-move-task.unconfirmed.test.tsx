import { type QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { BoardResponse } from '@app/contracts';
import { taskKeys, useBoard } from '@/entities/task';
import { CONFIRM_LIMIT_MS, createQueryClient, keepUnconfirmedDataOut } from '@/shared/api';
import { toast } from '@/shared/ui/toast';
import { useMoveTask } from './use-move-task';
import messages from '../../../../messages/en/task.json';

vi.mock('@/shared/ui/toast', () => ({ toast: vi.fn() }));

const uuid = (n: number) => `0198e99f-5b4d-7b3f-b58f-0e675c876e0${String(n)}`;
const DONE = uuid(2);

const board = {
  columns: [
    {
      id: uuid(1),
      name: 'To do',
      category: 'TODO',
      position: 'a0',
      tasks: [3, 4].map((n) => ({
        id: uuid(n),
        key: `WEB-${String(n)}`,
        number: n,
        title: `Card ${String(n)}`,
        position: `a${String(n)}`,
        priority: 'MEDIUM',
        assignee: null,
        dueAt: null,
        blockedReason: null,
        version: 1,
      })),
    },
    { id: DONE, name: 'Done', category: 'DONE', position: 'a1', tasks: [] },
  ],
} satisfies BoardResponse;

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.mocked(toast).mockClear();
});

/** As on the page: the cards are there only while the board is loaded. */
function useCards() {
  const { data } = useBoard('team', 'WEB');
  return useMoveTask('team', 'WEB', data ?? { columns: [] });
}

/** Two moves on their way, the second waiting for the first, when the board goes unconfirmed. */
async function twoMoves() {
  const moves: { url: string; answer: (response: Response) => void }[] = [];
  const reads: ((response: Response) => void)[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      if ((init?.method ?? 'GET') !== 'GET') {
        return new Promise<Response>((answer) => moves.push({ url, answer }));
      }
      return new Promise<Response>((answer) => reads.push(answer));
    }),
  );
  const queryClient: QueryClient = createQueryClient({ retry: false });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <NextIntlClientProvider locale="en" messages={{ task: messages }}>
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    </NextIntlClientProvider>
  );
  const { result, unmount } = renderHook(useCards, { wrapper });
  const settle = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms));
  await settle();
  reads[0]!(Response.json(board));
  await settle();
  const keeper = keepUnconfirmedDataOut(queryClient, {
    covers: ({ queryKey }) => queryKey[0] === taskKeys.board('team', 'WEB')[0],
  });
  const drop = (n: number) => {
    act(() => {
      result.current.move(
        {
          taskId: uuid(n),
          taskKey: `WEB-${String(n)}`,
          version: 1,
          position: `a${String(n)}`,
          leftColumn: false,
        },
        { columnId: DONE },
      );
    });
  };
  drop(3);
  drop(4);
  await settle();
  expect(moves).toHaveLength(1);

  keeper.doubt();
  void queryClient.invalidateQueries({ queryKey: taskKeys.board('team', 'WEB') });
  await settle(CONFIRM_LIMIT_MS);
  expect(queryClient.getQueryData(taskKeys.board('team', 'WEB'))).toBeUndefined();
  // Both are still waited for.
  expect(result.current.pendingTaskKeys).toEqual(['WEB-3', 'WEB-4']);
  return { result, unmount, settle, moves, reads, keeper };
}

it('goes on with the moves of a board that no read has confirmed, and tells of one it cannot send (UL-1115)', async () => {
  const { unmount, moves, keeper } = await twoMoves();
  unmount();

  await act(async () => {
    moves[0]!.answer(
      Response.json({
        ...board.columns[0]!.tasks[0],
        version: 2,
        status: 'DONE',
        column: { id: DONE, name: 'Done', category: 'DONE' },
      }),
    );
    await vi.advanceTimersByTimeAsync(0);
  });
  // The second has no board to find its place on: it is not sent, and the user hears of it.
  expect(moves).toHaveLength(1);
  expect(toast).toHaveBeenCalledTimes(1);
  expect(vi.mocked(toast).mock.calls[0]![0].title).toMatch(/WEB-4/);
  keeper.stop();
});

it('gives the moves up without a word once the board is refused (UL-1115)', async () => {
  const { result, settle, reads, keeper } = await twoMoves();
  reads.at(-1)!(Response.json({ statusCode: 404, code: 'project.not_found' }, { status: 404 }));
  await settle();
  expect(result.current.pendingTaskKeys).toEqual([]);
  expect(toast).not.toHaveBeenCalled();
  keeper.stop();
});
