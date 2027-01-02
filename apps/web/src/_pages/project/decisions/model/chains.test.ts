import type { DecisionResponse } from '@app/contracts';
import { describe, expect, it } from 'vitest';
import { buildDecisionChains } from './chains';

function decision(id: string, supersedes?: string): DecisionResponse {
  return {
    id,
    projectKey: 'WEB',
    title: id,
    body: 'why',
    status: 'ACCEPTED',
    author: { id: 'ann', name: 'Ann' },
    createdAt: '2026-12-10T09:00:00.000Z',
    sourceMessage: null,
    sourceThread: null,
    supersedes: supersedes === undefined ? null : { id: supersedes, title: supersedes },
    supersedeReason: supersedes === undefined ? null : `${supersedes} was wrong`,
    supersededBy: null,
    tasks: [],
  };
}

/** Each chain as `[rootId, current, ...predecessors]`. */
const shape = (decisions: DecisionResponse[]) =>
  buildDecisionChains(decisions).map(({ rootId, current, predecessors }) => [
    rootId,
    current.id,
    ...predecessors.map((link) => link.decision.id),
  ]);

describe('buildDecisionChains', () => {
  it('puts the current decision on top of a chain of three, with the reason of each step', () => {
    const [chain, ...rest] = buildDecisionChains([
      decision('c', 'b'),
      decision('b', 'a'),
      decision('a'),
    ]);
    expect(rest).toEqual([]);
    expect(chain?.current.id).toBe('c');
    expect(
      chain?.predecessors.map((link) => [link.decision.id, link.replacedBy.supersedeReason]),
    ).toEqual([
      ['b', 'b was wrong'],
      ['a', 'a was wrong'],
    ]);
  });

  it('keeps independent chains apart, ordered by their current decisions', () => {
    expect(
      shape([
        decision('b2', 'b1'),
        decision('a2', 'a1'),
        decision('b1'),
        decision('x'),
        decision('a1'),
      ]),
    ).toEqual([
      ['b1', 'b2', 'b1'],
      ['a1', 'a2', 'a1'],
      ['x', 'x'],
    ]);
  });

  it('ends a chain at a predecessor missing from the list', () => {
    expect(shape([decision('c', 'b'), decision('a')])).toEqual([
      ['c', 'c'],
      ['a', 'a'],
    ]);
  });

  it('keeps a replaced decision on top while its replacement is missing from the list', () => {
    const replaced: DecisionResponse = {
      ...decision('a'),
      status: 'SUPERSEDED',
      supersededBy: { id: 'b', title: 'b' },
    };
    expect(shape([replaced])).toEqual([['a', 'a']]);
  });

  it('neither hangs on a circle nor loses its decisions', () => {
    expect(shape([decision('x'), decision('b', 'a'), decision('a', 'b')])).toEqual([
      ['x', 'x'],
      ['a', 'b', 'a'],
    ]);
    expect(shape([decision('a', 'a')])).toEqual([['a', 'a']]);
  });
});
