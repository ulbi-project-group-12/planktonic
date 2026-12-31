import type { BoardResponse, BoardTask } from '@app/contracts';
import { describe, expect, it } from 'vitest';
import { type DropPlace, moveTarget, placeAtTop } from './move-target';

const card = (id: string, version = 1): BoardTask => ({
  id,
  key: 'WEB-1',
  number: 1,
  title: id,
  position: 'a0',
  priority: 'MEDIUM',
  assignee: null,
  dueAt: null,
  blockedReason: null,
  version,
});

const board: BoardResponse = {
  columns: [
    { id: 'todo', name: 'To do', category: 'TODO', position: 'a0', tasks: [card('one', 4)] },
    {
      id: 'progress',
      name: 'In progress',
      category: 'IN_PROGRESS',
      position: 'a1',
      tasks: [card('two'), card('three'), card('four'), card('five')],
    },
    { id: 'done', name: 'Done', category: 'DONE', position: 'a2', tasks: [] },
  ],
};

/** `"<card> <edge>"`, or nothing for the end of the column. */
function place(columnId: string, next?: string): DropPlace {
  if (!next) return { columnId };
  const [taskId = '', edge] = next.split(' ');
  return { columnId, nextTo: { taskId, edge: edge === 'top' ? 'top' : 'bottom' } };
}

const pair = (beforeId: string | null, afterId: string | null, version = 1) => ({
  data: { toColumnId: 'progress', beforeId, afterId, version },
});

describe('moveTarget', () => {
  it.each([
    ['the start', 'two top', null, 'two'],
    ['the middle, under a card', 'three bottom', 'three', 'four'],
    ['the middle, over a card', 'four top', 'three', 'four'],
    ['the end, under the last card', 'five bottom', 'five', null],
    ['the end, on the column', undefined, 'five', null],
  ])('another column: %s', (_name, next, beforeId, afterId) => {
    expect(moveTarget(board, 'one', place('progress', next))).toEqual(pair(beforeId, afterId, 4));
  });

  // «three» is left out of its own pair.
  it.each([
    ['the start', 'two top', null, 'two'],
    ['the middle', 'four bottom', 'four', 'five'],
    ['the end, under the last card', 'five bottom', 'five', null],
    ['the end, on the column', undefined, 'five', null],
  ])('own column: %s', (_name, next, beforeId, afterId) => {
    expect(moveTarget(board, 'three', place('progress', next))).toEqual(pair(beforeId, afterId));
  });

  it('names no neighbour in an empty column', () => {
    expect(moveTarget(board, 'one', place('done'))).toEqual({
      data: { toColumnId: 'done', beforeId: null, afterId: null, version: 4 },
    });
  });

  it.each([
    ['on itself, upper half', 'three', 'three top'],
    ['on itself, lower half', 'three', 'three bottom'],
    ['under the card above', 'three', 'two bottom'],
    ['over the card below', 'three', 'four top'],
    ['on the column, being last already', 'five', undefined],
    ['on the column, being alone', 'one', undefined],
  ])('sends nothing for a drop %s', (_name, taskId, next) => {
    const columnId = taskId === 'one' ? 'todo' : 'progress';
    expect(moveTarget(board, taskId, place(columnId, next))).toEqual({ skip: 'same' });
  });

  it.each([
    ['the card left the board', 'gone', place('done')],
    ['the column left the board', 'one', place('gone')],
    ['the neighbour left the column', 'one', place('progress', 'gone top')],
    ['the neighbour is in another column', 'two', place('progress', 'one top')],
    ['the card left the column it was dropped on itself in', 'one', place('progress', 'one top')],
  ])('refuses when %s', (_name, taskId, at) => {
    expect(moveTarget(board, taskId, at)).toEqual({ skip: 'gone' });
  });
});

describe('placeAtTop', () => {
  it('takes the first card of the whole column', () => {
    expect(placeAtTop(board, 'progress', 'one')).toEqual(place('progress', 'two top'));
  });

  it('skips the moved card itself', () => {
    expect(placeAtTop(board, 'progress', 'two')).toEqual(place('progress', 'three top'));
  });

  it('is the column itself when no other card is there', () => {
    expect(placeAtTop(board, 'done', 'one')).toEqual(place('done'));
    expect(placeAtTop(board, 'todo', 'one')).toEqual(place('todo'));
  });
});
