import type { BoardResponse, BoardTask } from '@app/contracts';
import { describe, expect, it } from 'vitest';
import { moveTarget } from './move-target';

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
      tasks: [card('two'), card('three')],
    },
    { id: 'done', name: 'Done', category: 'DONE', position: 'a2', tasks: [] },
  ],
};

describe('moveTarget', () => {
  it('puts the card after the last one of a filled column, with the card’s version', () => {
    expect(moveTarget(board, 'one', 'progress')).toEqual({
      toColumnId: 'progress',
      beforeId: 'three',
      afterId: null,
      version: 4,
    });
  });

  it('names no neighbour in an empty column', () => {
    expect(moveTarget(board, 'one', 'done')).toEqual({
      toColumnId: 'done',
      beforeId: null,
      afterId: null,
      version: 4,
    });
  });

  it('sends nothing for the card’s own column, even for a card that is not the last there', () => {
    expect(moveTarget(board, 'two', 'progress')).toBeNull();
    expect(moveTarget(board, 'three', 'progress')).toBeNull();
  });

  it('sends nothing for a card or a column that left the board', () => {
    expect(moveTarget(board, 'gone', 'done')).toBeNull();
    expect(moveTarget(board, 'one', 'gone')).toBeNull();
  });
});
