import type { WorkspaceRole } from '@app/contracts';

/**
 * Roster order per the members mockup: the owner row first, everyone else by name in the
 * interface language's collation — the api answers plain name order (workspace.repository
 * listMembers).
 */
export function orderMembers<T extends { name: string; role: WorkspaceRole }>(
  members: readonly T[],
  locale: string,
): T[] {
  const nameCollator = new Intl.Collator(locale, { sensitivity: 'accent' });
  return [...members].sort((a, b) => {
    const ownerFirst = Number(b.role === 'OWNER') - Number(a.role === 'OWNER');
    return ownerFirst !== 0 ? ownerFirst : nameCollator.compare(a.name, b.name);
  });
}
