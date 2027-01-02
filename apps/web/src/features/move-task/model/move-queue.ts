import { hashKey, type Mutation, type QueryClient } from '@tanstack/react-query';
import type { BoardResponse, MoveTaskResponse } from '@app/contracts';
import { applyBoardEvent, taskKeys } from '@/entities/task';
import {
  ApiError,
  getSessionStamp,
  getTaskMoveMutationKey,
  isAccessRefusal,
  isApiError,
  isDataHeldBack,
  taskMove,
} from '@/shared/api';
import { moveTarget } from '../lib/move-target';
import type { PlacedTask } from '../lib/pending-moves';

export interface BoardAddress {
  slug: string;
  key: string;
}

/** Where the server has a card. */
export interface ServerPlace {
  columnId: string;
  position: string;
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
  /** Where the card stood for the server then. Follows the user's own moves as the version does. */
  from: ServerPlace;
  /** The session of the drop: no other one sends or shows it. */
  stamp: string;
}

/** `null` when the card stood in the place already and nothing was sent. */
export type MoveAnswer = MoveTaskResponse | null;

type Move = Mutation<MoveAnswer, unknown, Drop>;

export const isSameBoard = (a: BoardAddress, b: BoardAddress) =>
  a.slug === b.slug && a.key === b.key;

/**
 * With the board in it: a hook that is given another board then lets go of the moves on their way,
 * and they go on in the queue of their own one.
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

/**
 * `false` once a move has been taken out of the queue, or its session has ended: it must not be
 * sent, and whatever comes of it is nobody's news.
 */
export function isQueued(queryClient: QueryClient, drop: Drop): boolean {
  return pendingDrops(queryClient, drop).includes(drop);
}

/** The move was taken out of the queue: nothing was sent, and there is nothing to tell. */
export class MoveNotSentError extends Error {}

/** One that waits never starts then; the answer to one on its way touches nothing (`isQueued`). */
function remove(queryClient: QueryClient, moves: Move[]): void {
  for (const move of moves) queryClient.getMutationCache().remove(move);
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

/** A gateway gave up waiting: the api may have gone on. */
const GATEWAY_STATUSES = [502, 504];

/**
 * The moves of a card whose fate is unknown: the server may have done them and only the answer was
 * lost. Kept for some minutes, as every ended mutation.
 */
export function unansweredMoves(
  queryClient: QueryClient,
  { taskId, ...address }: BoardAddress & { taskId: string },
): Drop[] {
  const failed = queryClient
    .getMutationCache()
    .findAll({ ...boardMoves(address), status: 'error' }) as unknown as Move[];
  return failed.flatMap(({ state: { error, variables } }) =>
    variables?.taskId === taskId && (!isApiError(error) || GATEWAY_STATUSES.includes(error.status))
      ? variables
      : [],
  );
}

/** Later moves of the card were dropped on top of this one, so they follow its version. */
export function moveAnswered(queryClient: QueryClient, drop: Drop, answer: MoveTaskResponse): void {
  for (const waiting of pendingDrops(queryClient, drop)) {
    if (waiting.taskId !== drop.taskId) continue;
    waiting.version = answer.version;
    waiting.from = { columnId: answer.column.id, position: answer.position };
  }
}

/**
 * Whether the board is off the screen only because no read has confirmed it since a connect
 * (UL-1115). Nobody has refused it, so the moves are not given up without a word.
 */
function isBoardUnconfirmed(queryClient: QueryClient, { slug, key }: BoardAddress): boolean {
  const query = queryClient.getQueryCache().find({ queryKey: taskKeys.board(slug, key) });
  return query !== undefined && isDataHeldBack(query) && !isAccessRefusal(query.state.error);
}

/** Empties the queue as soon as the board is refused or taken away, until `stop()`. */
function watchBoard(queryClient: QueryClient, address: BoardAddress): () => void {
  const boardHash = hashKey(taskKeys.board(address.slug, address.key));
  return queryClient.getQueryCache().subscribe(({ query }) => {
    if (query.queryHash !== boardHash || loadedBoard(queryClient, address)) return;
    if (isBoardUnconfirmed(queryClient, address)) return;
    remove(queryClient, findPending(queryClient, address));
  });
}

/** The request of one drop. It starts when every earlier move of the board has been answered. */
export async function sendDrop(queryClient: QueryClient, drop: Drop): Promise<MoveAnswer> {
  if (!isQueued(queryClient, drop)) throw new MoveNotSentError();
  const board = loadedBoard(queryClient, drop);
  if (!board) {
    // There are no neighbours to name in the request: a failure the user is told about.
    if (isBoardUnconfirmed(queryClient, drop)) throw new ApiError(503, { code: 'server.internal' });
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
