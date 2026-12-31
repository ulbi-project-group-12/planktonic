import { describe, expect, it } from 'vitest';
import type { BoardResponse, BoardTask, TaskStatus } from '@app/contracts';
import {
  boardFiltersQuery,
  matchesBoardFilters,
  nextDayStart,
  dueBorders,
  NO_FILTERS,
  parseBoardFilters,
} from './board-filters';

const ANN = '0198e99f-5b4d-7b3f-b58f-0e675c876ec3';
const parse = (query: string) => parseBoardFilters(new URLSearchParams(query));

function task(extra: Partial<BoardTask> = {}): BoardTask {
  return {
    id: '0198e99f-5b4d-7b3f-b58f-0e675c876e01',
    key: 'WEB-1',
    number: 1,
    title: 'A task',
    position: 'a0',
    priority: 'MEDIUM',
    assignee: null,
    dueAt: null,
    blockedReason: null,
    version: 1,
    ...extra,
  };
}

describe('the address of the board filters (UL-302)', () => {
  it('reads what it writes', () => {
    const filters = { assignee: ANN, priorities: ['HIGH', 'URGENT'], due: 'week' } as const;
    const query = boardFiltersQuery({ ...filters, priorities: ['URGENT', 'HIGH'] }, '');
    expect(parse(query)).toEqual(filters);
    expect(decodeURIComponent(query)).toBe(`assignee=${ANN}&priority=HIGH,URGENT&due=week`);
  });

  it('reads a user id written in capitals', () => {
    expect(parse(`assignee=${ANN.toUpperCase()}`).assignee).toBe(ANN);
  });

  it('drops unknown values and reads "none"', () => {
    expect(parse('assignee=nobody&priority=NOW,low&due=tomorrow')).toEqual(NO_FILTERS);
    expect(parse('assignee=none&priority=NOW,LOW&due=none')).toEqual({
      assignee: 'none',
      priorities: ['LOW'],
      due: 'none',
    });
  });

  it('writes no parameter for every priority or none, and keeps the others', () => {
    const every = { ...NO_FILTERS, priorities: ['LOW', 'MEDIUM', 'HIGH', 'URGENT'] } as const;
    expect(
      boardFiltersQuery(
        { ...every, priorities: [...every.priorities] },
        'tab=1&priority=LOW&due=today',
      ),
    ).toBe('tab=1');
    expect(boardFiltersQuery(NO_FILTERS, `assignee=${ANN}`)).toBe('');
  });
});

describe('matchesBoardFilters (UL-302)', () => {
  const todo = { category: 'TODO' as TaskStatus };
  const done = { category: 'DONE' as TaskStatus };
  const ann = { id: ANN, name: 'Ann' };
  const now = new Date('2026-12-30T12:00:00.000Z'); // Wednesday
  const matches = (query: string, extra: Partial<BoardTask>, zone = 'UTC', column = todo) =>
    matchesBoardFilters(task(extra), column, parse(query), now, zone);

  it('needs every filter at once', () => {
    const query = `assignee=${ANN}&priority=HIGH&due=none`;
    expect(matches(query, { assignee: ann, priority: 'HIGH' })).toBe(true);
    expect(matches(query, { assignee: null, priority: 'HIGH' })).toBe(false);
    expect(matches(query, { assignee: ann, priority: 'LOW' })).toBe(false);
    expect(matches(query, { assignee: ann, priority: 'HIGH', dueAt: now.toISOString() })).toBe(
      false,
    );
    expect(matches('assignee=none', {})).toBe(true);
    expect(matches('assignee=none', { assignee: ann })).toBe(false);
  });

  it('marks overdue as the card does: a passed instant, never in a finished column', () => {
    expect(matches('due=overdue', { dueAt: '2026-12-30T11:59:59.000Z' })).toBe(true);
    expect(matches('due=overdue', { dueAt: '2026-12-30T12:00:00.000Z' })).toBe(false);
    expect(matches('due=overdue', { dueAt: '2026-12-29T00:00:00.000Z' }, 'UTC', done)).toBe(false);
    expect(matches('due=overdue', {})).toBe(false);
  });

  it('takes today by the calendar of the zone', () => {
    // 22:00 UTC is already the 31st in Moscow and still the 30th in Los Angeles.
    const dueAt = '2026-12-30T22:00:00.000Z';
    expect(matches('due=today', { dueAt }, 'UTC')).toBe(true);
    expect(matches('due=today', { dueAt }, 'Europe/Moscow')).toBe(false);
    expect(matches('due=today', { dueAt }, 'America/Los_Angeles')).toBe(true);
    // 07:00 UTC on the 30th is the 29th, 23:00, in Los Angeles.
    const night = '2026-12-30T07:00:00.000Z';
    expect(matches('due=today', { dueAt: night }, 'Europe/Moscow')).toBe(true);
    expect(matches('due=today', { dueAt: night }, 'America/Los_Angeles')).toBe(false);
  });

  it('takes the week from Monday to Sunday, its passed days included', () => {
    const week = (dueAt: string, zone?: string) => matches('due=week', { dueAt }, zone);
    expect(week('2026-12-28T00:00:00.000Z')).toBe(true); // Monday
    expect(week('2026-12-27T23:59:00.000Z')).toBe(false); // Sunday before
    expect(week('2027-01-03T23:59:00.000Z')).toBe(true); // Sunday
    expect(week('2027-01-04T00:00:00.000Z')).toBe(false);
    expect(week('2026-12-27T23:59:00.000Z', 'Europe/Moscow')).toBe(true);
  });
});

describe('the next border of the due filter (UL-302)', () => {
  const at = (iso: string) => new Date(iso);
  const next = (iso: string, zone: string) => new Date(nextDayStart(at(iso), zone)).toISOString();

  it('is the next midnight of the zone, also across a clock change', () => {
    expect(next('2026-12-30T12:00:00.000Z', 'Europe/Moscow')).toBe('2026-12-30T21:00:00.000Z');
    expect(next('2026-12-30T12:00:00.000Z', 'America/Los_Angeles')).toBe(
      '2026-12-31T08:00:00.000Z',
    );
    // The day the clocks go forward is 23 hours long.
    expect(next('2027-03-14T08:00:00.000Z', 'America/Los_Angeles')).toBe(
      '2027-03-15T07:00:00.000Z',
    );
  });

  it('for "overdue" is between the deadline passed last and the closest one ahead', () => {
    const board = {
      columns: [
        {
          tasks: [
            task({ dueAt: '2026-12-01T00:00:00.000Z' }),
            task({ dueAt: '2026-12-30T15:00:00.000Z' }),
            task({ dueAt: '2026-12-30T13:00:00.000Z' }),
            task(),
          ],
        },
      ],
    } as BoardResponse;
    const now = Date.parse('2026-12-30T12:00:00.000Z');
    expect(dueBorders(board, 'overdue', now, 'UTC')).toEqual({
      last: Date.parse('2026-12-01T00:00:00.001Z'),
      next: Date.parse('2026-12-30T13:00:00.001Z'),
    });
    const tomorrow = Date.parse('2026-12-31T00:00:00.000Z');
    for (const due of ['today', 'week'] as const) {
      expect(dueBorders(board, due, now, 'UTC')).toEqual({ last: tomorrow - 1, next: tomorrow });
    }
    for (const due of ['none', undefined] as const) {
      expect(dueBorders(board, due, now, 'UTC')).toEqual({ last: 0, next: undefined });
    }
  });
});
