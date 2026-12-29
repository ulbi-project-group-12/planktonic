import type { BoardResponse, BoardTask } from '@app/contracts';
import { describe, expect, it } from 'vitest';
import type { DropPlace } from './move-target';
import { movesLeaningOn, placeStillThere, withPendingMoves } from './pending-moves';

const card = (id: string): BoardTask => ({
  id,
  key: 'WEB-1',
  number: 1,
  title: id,
  position: 'a0',
  priority: 'MEDIUM',
  assignee: null,
  dueAt: null,
  blockedReason: null,
  version: 1,
});

/** Column ids with the ids of their cards. */
function board(columns: Record<string, string[]>): BoardResponse {
  return {
    columns: Object.entries(columns).map(([id, tasks]) => ({
      id,
      name: id,
      category: 'TODO',
      position: 'a0',
      tasks: tasks.map(card),
    })),
  };
}

const cards = ({ columns }: BoardResponse) =>
  Object.fromEntries(columns.map(({ id, tasks }) => [id, tasks.map((task) => task.id)]));

/** `"a > done"`, `"a > done, under b"`, `"a > done, over b"`. */
function move(text: string): { taskId: string; place: DropPlace } {
  const [, taskId = '', columnId = '', side, nextTo] =
    /^(\w+) > (\w+)(?:, (under|over) (\w+))?$/.exec(text) ?? [];
  if (!nextTo) return { taskId, place: { columnId } };
  const edge = side === 'over' ? 'top' : 'bottom';
  return { taskId, place: { columnId, nextTo: { taskId: nextTo, edge } } };
}

const start = board({ todo: ['a', 'b', 'c'], doing: ['d', 'e'], done: [] });

describe('withPendingMoves', () => {
  it.each([
    ['the end of another column', ['a > doing'], { todo: ['b', 'c'], doing: ['d', 'e', 'a'] }],
    ['an empty column', ['a > done'], { todo: ['b', 'c'], done: ['a'] }],
    ['over a card', ['a > doing, over e'], { todo: ['b', 'c'], doing: ['d', 'a', 'e'] }],
    ['under a card', ['a > doing, under d'], { todo: ['b', 'c'], doing: ['d', 'a', 'e'] }],
    ['its own column', ['a > todo, under b'], { todo: ['b', 'a', 'c'] }],
    [
      'beside a card that is gone',
      ['a > doing, over b'],
      { todo: ['b', 'c'], doing: ['d', 'e', 'a'] },
    ],
    ['a column that is gone', ['a > review'], {}],
    ['a card that is gone', ['x > done'], {}],
    [
      'two moves of one card',
      ['a > done', 'a > doing'],
      { todo: ['b', 'c'], doing: ['d', 'e', 'a'] },
    ],
    ['there and back', ['a > done', 'a > todo'], { todo: ['b', 'c', 'a'] }],
    [
      'a card beside a moved one',
      ['a > done', 'b > done, over a'],
      { todo: ['c'], done: ['b', 'a'] },
    ],
  ])('%s', (_name, moves, changed) => {
    const before = cards(start);
    expect(cards(withPendingMoves(start, moves.map(move)))).toEqual({ ...before, ...changed });
    expect(cards(start)).toEqual(before);
  });

  it('keeps the columns it does not touch, and the whole board when nothing moves', () => {
    const shown = withPendingMoves(start, [move('a > done')]);
    expect(shown.columns[1]).toBe(start.columns[1]);
    expect(shown.columns[2]?.tasks[0]).toBe(start.columns[0]?.tasks[0]);
    expect(withPendingMoves(start, [])).toBe(start);
    expect(withPendingMoves(start, [move('c > todo')])).toBe(start);
  });
});

describe('movesLeaningOn', () => {
  it('finds the later moves of the card, those beside it, and what leans on them', () => {
    const waiting = ['b > done, under a', 'c > done', 'a > doing', 'd > done, over b', 'e > todo'];
    expect(movesLeaningOn(move('a > done'), waiting.map(move))).toEqual(
      ['b > done, under a', 'a > doing', 'd > done, over b'].map(move),
    );
  });
});

describe('placeStillThere', () => {
  it('is the end of the column once the card beside the place has left it', () => {
    expect(placeStillThere(start, move('a > doing, over d'))).toEqual(
      move('a > doing, over d').place,
    );
    expect(placeStillThere(start, move('a > doing, over b'))).toEqual({ columnId: 'doing' });
  });
});
