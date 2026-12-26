import { screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { BoardTask } from '@app/contracts';
import { renderWithIntl } from '@/shared/lib/testing';
import { TaskBoardCard } from './task-board-card';

function task(extra: Partial<BoardTask> = {}): BoardTask {
  return {
    id: '0198e99f-5b4d-7b3f-b58f-0e675c876e42',
    key: 'WEB-42',
    number: 42,
    title: 'Показать срок на карточке доски',
    position: 'a0',
    priority: 'HIGH',
    assignee: { id: '0198e99f-5b4d-7b3f-b58f-0e675c876ec3', name: 'Ann Lee' },
    dueAt: null,
    blockedReason: null,
    version: 1,
    ...extra,
  };
}

function Card(props: Partial<Parameters<typeof TaskBoardCard>[0]> = {}) {
  return (
    <TaskBoardCard
      task={task()}
      columnCategory="IN_PROGRESS"
      workspaceSlug="alpha-team"
      projectKey="WEB"
      {...props}
    />
  );
}

describe('TaskBoardCard', () => {
  it('is one link to the task page, so click and Enter open the task', () => {
    renderWithIntl(<Card />, { locale: 'ru' });

    const link = screen.getByRole('link');
    expect(link).toHaveAttribute('href', '/workspaces/alpha-team/projects/WEB/tasks/WEB-42');
  });

  it('shows the key, the title, the assignee and the priority', () => {
    renderWithIntl(<Card />, { locale: 'ru' });

    expect(screen.getByText('WEB-42')).toBeInTheDocument();
    expect(screen.getByText('Показать срок на карточке доски')).toBeInTheDocument();
    expect(screen.getByText('Ann Lee')).toBeInTheDocument();
    expect(screen.getByText('Высокий')).toBeInTheDocument();
  });

  it('marks an overdue deadline with the word «overdue», not by color alone', () => {
    renderWithIntl(<Card task={task({ dueAt: '2020-01-01T00:00:00.000Z' })} />, { locale: 'ru' });

    expect(screen.getByText('Просрочено')).toBeInTheDocument();
  });

  it('is never overdue in a done column or without a deadline', () => {
    renderWithIntl(
      <Card task={task({ dueAt: '2020-01-01T00:00:00.000Z' })} columnCategory="DONE" />,
      { locale: 'ru' },
    );

    expect(screen.queryByText('Просрочено')).not.toBeInTheDocument();
  });

  it('shows no deadline row when the task has none', () => {
    const { container } = renderWithIntl(<Card />, { locale: 'ru' });

    expect(container.querySelector('time')).not.toBeInTheDocument();
    expect(screen.queryByText('Без срока')).not.toBeInTheDocument();
    expect(screen.queryByText('Просрочено')).not.toBeInTheDocument();
  });

  it('reads the assignee by name, without the avatar initials', () => {
    renderWithIntl(<Card />, { locale: 'ru' });

    const link = screen.getByRole('link');
    expect(link).toHaveAccessibleName(expect.stringContaining('Ann Lee'));
    expect(link).not.toHaveAccessibleName(expect.stringContaining('AL'));
  });

  it('marks a blocked task with a word and reads the reason, not by color alone (UL-304)', () => {
    renderWithIntl(<Card task={task({ blockedReason: 'Ждём API' })} />, { locale: 'ru' });

    expect(screen.getByRole('link')).toHaveAccessibleName(
      expect.stringContaining('Заблокирована: Ждём API'),
    );
    const mark = screen.getByTitle('Ждём API');
    expect(mark).toHaveTextContent('Заблокирована');
    // The hidden text is absolutely positioned: without this it widens the whole page.
    expect(mark).toHaveClass('relative');
  });

  it('has no blocked mark without a reason', () => {
    renderWithIntl(<Card />, { locale: 'ru' });

    expect(screen.queryByText('Заблокирована')).not.toBeInTheDocument();
  });
});
