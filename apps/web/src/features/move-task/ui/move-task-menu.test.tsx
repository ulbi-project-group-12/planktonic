import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { BoardResponse, BoardTask } from '@app/contracts';
import { renderWithApi } from '@/shared/lib/testing';
import { moveTarget, placeAtTop } from '../lib/move-target';
import { MoveTaskMenu } from './move-task-menu';

vi.mock('../lib/move-target', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/move-target')>();
  return {
    ...actual,
    moveTarget: vi.fn(actual.moveTarget),
    placeAtTop: vi.fn(actual.placeAtTop),
  };
});

const task: BoardTask = {
  id: '0198e99f-5b4d-7b3f-b58f-000000000001',
  key: 'WEB-1',
  number: 1,
  title: 'Task 1',
  position: 'a1',
  priority: 'MEDIUM',
  assignee: null,
  dueAt: null,
  blockedReason: null,
  version: 1,
};

const board: BoardResponse = {
  columns: [
    {
      id: '0198e99f-5b4d-7b3f-b58f-0e675c876ea0',
      name: 'To do',
      category: 'TODO',
      position: 'a0',
      tasks: [task],
    },
  ],
};

describe('MoveTaskMenu', () => {
  it('works out no place while it is closed: every card of the board has one', async () => {
    renderWithApi(<MoveTaskMenu board={board} task={task} onMove={vi.fn()} />);

    expect(moveTarget).not.toHaveBeenCalled();
    expect(placeAtTop).not.toHaveBeenCalled();
    await userEvent.setup().click(screen.getByRole('button'));
    expect(await screen.findByRole('menu')).toBeInTheDocument();
    expect(placeAtTop).toHaveBeenCalled();
  });
});
