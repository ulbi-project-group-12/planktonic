import { describe, expect, it } from 'vitest';
import { toggleReaction } from './toggle-reaction';

describe('toggleReaction', () => {
  it('adds a new chip at the end with count 1, marked mine', () => {
    expect(toggleReaction([{ emoji: '👍', count: 2, mine: false }], '🎉', true)).toEqual([
      { emoji: '👍', count: 2, mine: false },
      { emoji: '🎉', count: 1, mine: true },
    ]);
  });

  it("joins someone else's chip: count + 1, mine", () => {
    expect(toggleReaction([{ emoji: '👍', count: 2, mine: false }], '👍', true)).toEqual([
      { emoji: '👍', count: 3, mine: true },
    ]);
  });

  it('leaves a chip that still has other reactors: count - 1, not mine', () => {
    expect(toggleReaction([{ emoji: '👍', count: 3, mine: true }], '👍', false)).toEqual([
      { emoji: '👍', count: 2, mine: false },
    ]);
  });

  it('removes a chip the reader was the only one on', () => {
    expect(toggleReaction([{ emoji: '👍', count: 1, mine: true }], '👍', false)).toEqual([]);
  });

  it('changes nothing for a repeated put or a take-back of a reaction that is not there', () => {
    const chips = [{ emoji: '👍', count: 1, mine: true }];
    expect(toggleReaction(chips, '👍', true)).toEqual(chips);
    expect(toggleReaction(chips, '🎉', false)).toEqual(chips);
    expect(toggleReaction([{ emoji: '👍', count: 1, mine: false }], '👍', false)).toEqual([
      { emoji: '👍', count: 1, mine: false },
    ]);
  });

  it('is undone by the inverse toggle (the rollback after a server error)', () => {
    const chips = [
      { emoji: '👍', count: 2, mine: false },
      { emoji: '🚀', count: 1, mine: true },
    ];
    expect(toggleReaction(toggleReaction(chips, '👍', true), '👍', false)).toEqual(chips);
    expect(toggleReaction(toggleReaction(chips, '🎉', true), '🎉', false)).toEqual(chips);
  });
});
