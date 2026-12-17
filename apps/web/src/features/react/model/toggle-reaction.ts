import type { MessageReaction } from '@app/contracts';

/**
 * The chips after the reader puts (`on`) or takes back an emoji — the optimistic picture before
 * the server answers, and its exact inverse for the rollback. Pure: the same input gives the same
 * chips, so applying `on` and then `!on` returns to where it started (a chip that the toggle
 * created disappears again, one it emptied comes back at the end).
 *
 * Putting an emoji the reader already put, or taking back one they did not, changes nothing:
 * the server treats both as no-ops too.
 */
export function toggleReaction(
  reactions: readonly MessageReaction[],
  emoji: string,
  on: boolean,
): MessageReaction[] {
  const index = reactions.findIndex((chip) => chip.emoji === emoji);
  const chip = index === -1 ? undefined : reactions[index];
  if (on) {
    if (chip === undefined) return [...reactions, { emoji, count: 1, mine: true }];
    if (chip.mine) return [...reactions];
    return reactions.map((item, i) =>
      i === index ? { ...item, count: item.count + 1, mine: true } : item,
    );
  }
  if (!chip?.mine) return [...reactions];
  if (chip.count <= 1) return reactions.filter((_, i) => i !== index);
  return reactions.map((item, i) =>
    i === index ? { ...item, count: item.count - 1, mine: false } : item,
  );
}
