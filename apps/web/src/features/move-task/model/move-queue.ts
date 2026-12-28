import { hashKey, type Mutation, type QueryClient } from '@tanstack/react-query';
import type { BoardResponse, MoveTaskResponse } from '@app/contracts';
import { applyBoardEvent, taskKeys } from '@/entities/task';
import {
  ApiError,
  assertSessionStamp,
  getSessionStamp,
  getTaskMoveMutationKey,
  isAccessRefusal,
  taskMove,
} from '@/shared/api';
import { moveTarget } from '../lib/move-target';
import type { PlacedTask } from '../lib/pending-moves';

export interface BoardAddress {
  slug: string;
  key: string;
}

/**
 * One drop: the variables of its mutation. The place is kept as the user chose it, and turned into
 * neighbours when the request starts, on the board of that moment.
 */
export interface Drop extends BoardAddress, PlacedTask {
  taskKey: string;
  /**
   * What the user saw when they dropped the card, never what the board has learned since: a change
   * of somebody else while the move waited must end in a 409. Only the answer to an earlier move
   * of this card in the same queue raises it (`moveAnswered`).
   */
  version: number;
  /** The session of the drop: no other one sends or shows it. */
  stamp: string;
}

/** `null` when the card stood in the place already and nothing was sent. */
export type MoveAnswer = MoveTaskResponse | null;

type Move = Mutation<MoveAnswer, unknown, Drop>;

export const isSameBoard = (a: BoardAddress, b: BoardAddress) =>
  a.slug === b.slug && a.key === b.key;

/**
 * With the board in it: under one key for all, a hook that is given another board would put the
 * move on its way into the queue of that one, and nothing would start the next move of its own.
 */
export const moveKey = ({ slug, key }: BoardAddress) => [...getTaskMoveMutationKey(), slug, key];

/** The moves of this session, on this board, in the order of the drops. */
export function boardMoves(address: BoardAddress) {
  return {
    mutationKey: moveKey(address),
    predicate: ({ state }: { state: { variables?: unknown } }) =>
      (state.variables as Drop | undefined)?.stamp === getSessionStamp(),
  };
}

function findPending(queryClient: QueryClient, address: BoardAddress): Move[] {
  return queryClient
    .getMutationCache()
    .findAll({ ...boardMoves(address), status: 'pending' }) as unknown as Move[];
}

/** Read at the moment of the call: a render may be older than the drop it has to see. */
export function pendingDrops(queryClient: QueryClient, address: BoardAddress): Drop[] {
  return findPending(queryClient, address).flatMap(({ state }) => state.variables ?? []);
}

/** `false` once a move has been taken out of the queue: whatever comes of it is nobody's news. */
export function isQueued(queryClient: QueryClient, drop: Drop): boolean {
  return pendingDrops(queryClient, drop).includes(drop);
}

/** The move was taken out of the queue: nothing was sent, and there is nothing to tell. */
export class MoveNotSentError extends Error {}

function remove(queryClient: QueryClient, moves: Move[]): void {
  const cache = queryClient.getMutationCache();
  for (const move of moves) cache.remove(move);
  // A waiting one would hang for ever: it starts, finds itself removed and ends unsent.
  for (const move of moves) move.continue().catch(() => undefined);
}

/** Takes these moves out: the board shows their cards where they were, and none is sent. */
export function removeDrops(queryClient: QueryClient, address: BoardAddress, drops: Drop[]): void {
  remove(
    queryClient,
    findPending(queryClient, address).filter(({ state }) =>
      drops.some((drop) => drop === state.variables),
    ),
  );
}

/** Drops the moves of other projects that have not been sent: another board has been opened. */
export function removeWaitingElsewhere(queryClient: QueryClient, address: BoardAddress): void {
  const waiting = queryClient
    .getMutationCache()
    .findAll({ mutationKey: getTaskMoveMutationKey(), status: 'pending' }) as unknown as Move[];
  remove(
    queryClient,
    waiting.filter(({ state: { isPaused, variables } }) => {
      return isPaused && variables !== undefined && !isSameBoard(variables, address);
    }),
  );
}

/**
 * The board with the answers to this tab's moves, where it does not hold them yet: its last read
 * failed, say, and an answer is not written over a failure.
 */
export function withAnswers(board: BoardResponse, answers: readonly MoveAnswer[]): BoardResponse {
  return answers.reduce((shown, answer) => {
    if (!answer) return shown;
    const { id: taskId, column, position, version } = answer;
    return applyBoardEvent(shown, { taskId, columnId: column.id, position, version }) ?? shown;
  }, board);
}

/** The loaded board as the server has told it. `undefined` when it refuses to show it. */
export function loadedBoard(
  queryClient: QueryClient,
  address: BoardAddress,
): BoardResponse | undefined {
  const { slug, key } = address;
  const read = queryClient.getQueryState<BoardResponse>(taskKeys.board(slug, key));
  if (!read?.data || isAccessRefusal(read.error)) return undefined;
  const answers = queryClient
    .getMutationCache()
    .findAll({ ...boardMoves(address), status: 'success' })
    .map(({ state }) => state.data as MoveAnswer);
  return withAnswers(read.data, answers);
}

/** Later moves of the card were dropped on top of this one, so they follow its version. */
export function moveAnswered(queryClient: QueryClient, drop: Drop, answer: MoveTaskResponse): void {
  for (const waiting of pendingDrops(queryClient, drop)) {
    if (waiting.taskId === drop.taskId) waiting.version = answer.version;
  }
}

/** Empties the queue as soon as the board is refused or taken away, until `stop()`. */
function watchBoard(queryClient: QueryClient, address: BoardAddress): () => void {
  const boardHash = hashKey(taskKeys.board(address.slug, address.key));
  return queryClient.getQueryCache().subscribe(({ query }) => {
    if (query.queryHash !== boardHash || loadedBoard(queryClient, address)) return;
    remove(queryClient, findPending(queryClient, address));
  });
}

/** The request of one drop. It starts when every earlier move of the board has been answered. */
export async function sendDrop(queryClient: QueryClient, drop: Drop): Promise<MoveAnswer> {
  assertSessionStamp(drop.stamp);
  if (!isQueued(queryClient, drop)) throw new MoveNotSentError();
  const board = loadedBoard(queryClient, drop);
  if (!board) {
    remove(queryClient, findPending(queryClient, drop));
    throw new MoveNotSentError();
  }
  const target = moveTarget(board, drop.taskId, drop.place);
  if ('skip' in target) {
    if (target.skip === 'same') return null;
    throw new ApiError(409, { code: 'task.version_conflict' });
  }
  const stop = watchBoard(queryClient, drop);
  try {
    const { slug, key, taskKey, version } = drop;
    return await taskMove(slug, key, taskKey, { ...target.data, version });
  } finally {
    stop();
  }
}
