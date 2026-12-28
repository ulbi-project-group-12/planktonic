import type { TaskEventResponse } from '@app/contracts';
import { describe, expect, it } from 'vitest';
import { groupTaskEvents } from './group-events';

const ann = { id: '0198e99f-5b4d-7b3f-b58f-0e675c876ec2', name: 'Ann' };
const bob = { id: '0198e99f-5b4d-7b3f-b58f-0e675c876ec3', name: 'Bob' };

function event(id: string, overrides: Partial<TaskEventResponse> = {}): TaskEventResponse {
  return {
    id,
    kind: 'TITLE',
    actorType: 'USER',
    actor: ann,
    deliveryId: null,
    before: 'a',
    after: 'b',
    createdAt: '2026-12-03T09:00:00.000Z',
    ...overrides,
  };
}

describe('groupTaskEvents', () => {
  it('puts the fields of one save into one group, newest first', () => {
    const groups = groupTaskEvents([
      event('5', { kind: 'DESCRIPTION' }),
      event('4'),
      event('3', { createdAt: '2026-12-03T08:00:00.000Z' }),
    ]);
    expect(groups.map((group) => group.events.map((e) => e.id))).toEqual([['5', '4'], ['3']]);
    expect(groups[0]!.id).toBe('5');
  });

  it('splits saves of different authors at the same moment', () => {
    const groups = groupTaskEvents([event('2'), event('1', { actor: bob })]);
    expect(groups).toHaveLength(2);
  });

  it('keeps a GitHub delivery apart from a person and from another delivery', () => {
    const github = { actorType: 'GITHUB' as const, actor: null };
    const groups = groupTaskEvents([
      event('3', { ...github, deliveryId: 'd-2' }),
      event('2', { ...github, deliveryId: 'd-1' }),
      event('1'),
    ]);
    expect(groups.map((group) => group.events.length)).toEqual([1, 1, 1]);
  });

  it('returns no groups for no events', () => {
    expect(groupTaskEvents([])).toEqual([]);
  });

  const moved = (id: string, number: number | null, kind = 'STATUS') =>
    event(id, {
      kind,
      actorType: 'GITHUB',
      actor: null,
      pullRequest:
        number === null
          ? null
          : { number, title: 'T', url: `https://github.com/acme/web/pull/${String(number)}` },
    });
  const shape = (events: TaskEventResponse[]) =>
    groupTaskEvents(events).map((group) => [
      group.pullRequest?.number ?? null,
      group.events.map((e) => e.id),
    ]);

  it('keeps two pull requests of one moment apart, and the fields of one together', () => {
    expect(shape([moved('2', 13), moved('1', 12)])).toEqual([
      [13, ['2']],
      [12, ['1']],
    ]);
    expect(shape([moved('2', 12, 'TITLE'), moved('1', 12)])).toEqual([[12, ['2', '1']]]);
  });

  // Rows of one save lack it only when the right ended between the reads of two pages.
  it('does not split a save over a row that lost its pull request', () => {
    expect(shape([moved('2', null, 'TITLE'), moved('1', 12)])).toEqual([[12, ['2', '1']]]);
    expect(shape([moved('2', 12, 'TITLE'), moved('1', null)])).toEqual([[12, ['2', '1']]]);
    expect(shape([moved('3', 13), moved('2', null), moved('1', 12)])).toEqual([
      [13, ['3', '2']],
      [12, ['1']],
    ]);
  });
});
