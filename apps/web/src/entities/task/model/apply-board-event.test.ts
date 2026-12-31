import type { BoardResponse, BoardTask, TaskResponse } from '@app/contracts';
import { describe, expect, it } from 'vitest';
import {
  applyBoardEvent,
  applyTaskRead,
  type BoardEvent,
  keepNewerCards,
  needsRead,
} from './apply-board-event';

const card = (id: string, position: string, version = 1): BoardTask => ({
  id,
  key: id === 'one' ? 'WEB-1' : 'WEB-2',
  number: 1,
  title: id,
  position,
  priority: 'MEDIUM',
  assignee: null,
  dueAt: null,
  blockedReason: null,
  version,
});

function board(todo: BoardTask[], done: BoardTask[] = []): BoardResponse {
  return {
    columns: [
      { id: 'todo', name: 'To do', category: 'TODO', position: 'a0', tasks: todo },
      { id: 'done', name: 'Done', category: 'DONE', position: 'a1', tasks: done },
    ],
  };
}

const event = (change: Partial<BoardEvent> = {}): BoardEvent => ({
  taskId: 'one',
  columnId: 'done',
  position: 'a1',
  version: 4,
  ...change,
});

const start = board([card('one', 'a0', 3), card('two', 'a1')], [card('x', 'a0'), card('y', 'a2')]);

/** The card ids of both columns, in order. */
const order = (state: BoardResponse | undefined) =>
  state?.columns.map(({ tasks }) => tasks.map(({ id }) => id));

describe('applyBoardEvent', () => {
  it('moves the card between its new neighbours, with the new position and version', () => {
    const next = applyBoardEvent(start, event());

    expect(order(next)).toEqual([['two'], ['x', 'one', 'y']]);
    expect(next?.columns[1]?.tasks[1]).toEqual(card('one', 'a1', 4));
    // Pure: the board it was given is as it was.
    expect(order(start)).toEqual([
      ['one', 'two'],
      ['x', 'y'],
    ]);
  });

  it.each([
    ['the start', 'Zz', ['one', 'x', 'y']],
    ['the end', 'a3', ['x', 'y', 'one']],
    // Byte order, not the order of a dictionary: «Z» comes before «a».
    ['between keys of another case', 'a0V', ['x', 'one', 'y']],
  ])('puts the card at %s of a column', (_name, position, expected) => {
    expect(order(applyBoardEvent(start, event({ position })))?.[1]).toEqual(expected);
  });

  it('puts the card into an empty column', () => {
    expect(order(applyBoardEvent(board([card('one', 'a0')]), event()))).toEqual([[], ['one']]);
  });

  it('puts a card below one whose key it has got, until the move of that one is heard of', () => {
    // The api gives a key again once it is free: «y» has moved, and its event is still on its way.
    const next = applyBoardEvent(start, event({ position: 'a2' }))!;
    expect(order(next)?.[1]).toEqual(['x', 'y', 'one']);

    const move = { taskId: 'y', columnId: 'done', version: 2 };
    expect(order(applyBoardEvent(next, { ...move, position: 'a1' }))?.[1]).toEqual([
      'x',
      'y',
      'one',
    ]);
    expect(order(applyBoardEvent(next, { ...move, position: 'a3' }))?.[1]).toEqual([
      'x',
      'one',
      'y',
    ]);
  });

  it('moves a card inside its own column and leaves the other column alone', () => {
    const next = applyBoardEvent(start, event({ columnId: 'todo', position: 'a2' }));

    expect(order(next)?.[0]).toEqual(['two', 'one']);
    expect(next?.columns[1]).toBe(start.columns[1]);
  });

  it('returns the same board for an older event and for one it has followed', () => {
    expect(applyBoardEvent(start, event({ version: 2 }))).toBe(start);
    // Dropped before anything else is looked at: a late event may name a column that is gone.
    expect(applyBoardEvent(start, event({ version: 2, columnId: 'gone' }))).toBe(start);
    const same = event({ version: 3, columnId: 'todo', position: 'a0' });
    expect(applyBoardEvent(start, same)).toBe(start);
  });

  it('takes the place of the version the card already has', () => {
    const next = applyBoardEvent(start, event({ version: 3 }));

    expect(order(next)).toEqual([['two'], ['x', 'one', 'y']]);
    expect(next?.columns[1]?.tasks[1]).toEqual(card('one', 'a1', 3));
  });

  it('asks for a read when the event of the next version leaves the card where it is', () => {
    // An edit of that version, and a move told of again: the card does not have the edit.
    const next = applyBoardEvent(start, event({ columnId: 'todo', position: 'a0' }))!;

    expect(next.columns[0]?.tasks[0]).toMatchObject({ version: 3, placedVersion: 4 });
    expect(needsRead(next, 'one')).toBe(true);
  });

  it('ends in the newest state when two events arrive in reverse order', () => {
    const newest = applyBoardEvent(start, event({ version: 5, columnId: 'done' }));
    if (!newest) throw new Error('a board expected');

    expect(applyBoardEvent(newest, event({ version: 4, columnId: 'todo' }))).toBe(newest);
  });

  it('keeps the version of the picture when the event skips one, and asks for a read', () => {
    const next = applyBoardEvent(start, event({ version: 5 }));
    if (!next) throw new Error('a board expected');

    expect(order(next)).toEqual([['two'], ['x', 'one', 'y']]);
    expect(next.columns[1]?.tasks[1]).toMatchObject({ version: 3, position: 'a1' });
    expect(needsRead(next, 'one')).toBe(true);
    // The move after it does not close the gap.
    const later = applyBoardEvent(next, event({ version: 6, position: 'a3' }));
    expect(later?.columns[1]?.tasks[2]).toMatchObject({ id: 'one', version: 3 });
  });

  it('needs no read after a series of moves that skips nothing', () => {
    let next = start;
    for (const [version, position] of [
      [4, 'a1'],
      [5, 'a3'],
      [6, 'a1'],
    ] as const) {
      next = applyBoardEvent(next, event({ version, position })) ?? next;
    }
    expect(next.columns[1]?.tasks[1]?.version).toBe(6);
    expect(needsRead(next, 'one')).toBe(false);
  });

  it('asks for a read when the board has no such task or column', () => {
    expect(applyBoardEvent(start, event({ taskId: 'new' }))).toBeUndefined();
    expect(applyBoardEvent(start, event({ columnId: 'new' }))).toBeUndefined();
  });
});

describe('keepNewerCards', () => {
  it('keeps a card that is newer than the read, its fields and its place', () => {
    const shown = board([card('two', 'a1')], [{ ...card('one', 'a5', 4), title: 'Renamed' }]);
    const read = board([card('one', 'a0', 3), card('two', 'a1')]);

    const kept = keepNewerCards(shown, read);

    expect(order(kept)).toEqual([['two'], ['one']]);
    expect(kept.columns[1]?.tasks[0]).toEqual({ ...card('one', 'a5', 4), title: 'Renamed' });
  });

  it('follows moves the read has missed, however many', () => {
    const shown = board([], [card('one', 'a5', 6)]);
    const kept = keepNewerCards(shown, board([card('one', 'a0', 3)]));

    expect(kept.columns[1]?.tasks[0]).toEqual(card('one', 'a5', 6));
  });

  it('keeps the newer fields of a card with a gap too, and leaves the gap open', () => {
    const shown = applyBoardEvent(
      board([{ ...card('one', 'a0', 3), title: 'Renamed' }]),
      event({ version: 7 }),
    );
    const kept = keepNewerCards(shown, board([card('one', 'a0', 2)]));

    expect(kept.columns[1]?.tasks[0]).toMatchObject({ title: 'Renamed', version: 3 });
    expect(needsRead(kept, 'one')).toBe(true);
  });

  it('closes a gap only when the read holds the change that was missed', () => {
    const shown = applyBoardEvent(start, event({ version: 5 }));
    const after = (version: number) =>
      keepNewerCards(shown, board([card('one', 'a0', version)], [])).columns[1]?.tasks[0];

    expect(after(4)).toEqual(card('one', 'a1', 5));
    expect(after(3)).toMatchObject({ position: 'a1', version: 3 });
    const read = board([card('one', 'a0', 5)]);
    expect(keepNewerCards(shown, read)).toBe(read);
  });

  it('keeps the gap when the read already has the place: the version between may be an edit', () => {
    const shown = applyBoardEvent(start, event({ version: 5 }));
    const kept = keepNewerCards(shown, board([], [card('one', 'a1', 4)]));

    expect(kept.columns[1]?.tasks[0]).toMatchObject({ version: 4, placedVersion: 5 });
  });

  it('takes the read as it is when it is as new, newer or the first', () => {
    const shown = board([], [card('one', 'a5', 4)]);
    for (const version of [4, 5]) {
      const read = board([card('one', 'a0', version)]);
      expect(keepNewerCards(shown, read)).toBe(read);
    }
    expect(keepNewerCards(undefined, start)).toBe(start);
  });

  it('does not bring back a card or a column the read does not have', () => {
    const shown = board([], [card('gone', 'a1', 9), card('one', 'a5', 4)]);
    const read: BoardResponse = { columns: board([card('one', 'a0', 3)]).columns.slice(0, 1) };

    expect(keepNewerCards(shown, read)).toBe(read);
  });
});

describe('applyTaskRead (UL-909)', () => {
  const TODO = { id: 'todo', name: 'To do', category: 'TODO' } as const;
  const DONE = { id: 'done', name: 'Done', category: 'DONE' } as const;
  const read = (version: number, column: TaskResponse['column'] = TODO): TaskResponse => ({
    id: 'one',
    key: 'WEB-1',
    number: 1,
    title: 'Renamed',
    description: 'Only the task itself has it',
    status: column.category,
    column,
    author: { id: 'ann', name: 'Ann' },
    assignee: { id: 'bob', name: 'Bob' },
    version,
    createdAt: '2026-12-30T10:00:00.000Z',
    priority: 'URGENT',
    dueAt: '2027-01-01T10:00:00.000Z',
    blockedReason: 'Waits for the design',
  });
  const changed = {
    title: 'Renamed',
    priority: 'URGENT',
    assignee: { id: 'bob', name: 'Bob' },
    dueAt: '2027-01-01T10:00:00.000Z',
    blockedReason: 'Waits for the design',
  };

  it('takes every field of the card, and nothing else, at the place it stands', () => {
    const next = applyTaskRead(start, read(4), true);

    expect(next?.columns[0]?.tasks).toEqual([
      { ...card('one', 'a0', 4), ...changed },
      card('two', 'a1'),
    ]);
    expect(next?.columns[1]).toBe(start.columns[1]);
  });

  it('changes nothing for a task that is not newer than the card', () => {
    expect(applyTaskRead(start, read(3), true)).toBe(start);
    expect(applyTaskRead(start, read(2), true)).toBe(start);
  });

  it.each([
    ['has changed columns', read(4, DONE), true],
    ['has a version nobody has named: it may have been moved', read(4), false],
    ['has skipped a version: it may have been moved', read(5), true],
  ])('is not enough when the task %s', (_name, task, isAnnounced) => {
    expect(applyTaskRead(start, task, isAnnounced)).toBeUndefined();
  });

  it('is not enough for a card the board does not hold', () => {
    expect(applyTaskRead(board([]), read(1), true)).toBeUndefined();
  });

  it('fills in what a move that skipped versions has left out, and keeps its place', () => {
    const skipped = applyBoardEvent(start, event({ version: 6 }))!;
    const after = (version: number, column = DONE as TaskResponse['column']) =>
      applyTaskRead(skipped, read(version, column), false)?.columns[1]?.tasks[1];

    expect(after(6)).toEqual({ ...card('one', 'a1', 6), ...changed });
    // The one version between has changed the column, so it is the move itself.
    expect(after(5, TODO)).toEqual({ ...card('one', 'a1', 6), ...changed });
    // Or it may be an edit.
    expect(after(5)).toEqual({ ...card('one', 'a1', 5), ...changed, placedVersion: 6 });
    expect(after(4)).toEqual({ ...card('one', 'a1', 4), ...changed, placedVersion: 6 });
  });
});
