import type { WorkspaceRole } from '@app/contracts';

const nameCollator = new Intl.Collator('ru', { sensitivity: 'accent' });

/**
 * Roster order per the members mockup: the owner row first, everyone else by name —
 * the api answers plain name order (workspace.repository listMembers).
 */
export function orderMembers<T extends { name: string; role: WorkspaceRole }>(
  members: readonly T[],
): T[] {
  return [...members].sort((a, b) => {
    const ownerFirst = Number(b.role === 'OWNER') - Number(a.role === 'OWNER');
    return ownerFirst !== 0 ? ownerFirst : nameCollator.compare(a.name, b.name);
  });
}
