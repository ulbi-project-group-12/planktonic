import type { ColumnCategory } from '../../generated/prisma/client.js';

/**
 * Display names are seeded data, not the invariant: code looks columns up by category. Keep the
 * four base rows in one place so project creation, task creation fallback and the dev seed agree.
 * `position` is the base board order (UL-293): the keys `generateNKeysBetween(null, null, 4)`
 * hands out, the same ones the backfill migration gave existing projects.
 */
export const BASE_BOARD_COLUMNS = [
  { name: 'To do', category: 'TODO', position: 'a0' },
  { name: 'In progress', category: 'IN_PROGRESS', position: 'a1' },
  { name: 'Review', category: 'REVIEW', position: 'a2' },
  { name: 'Done', category: 'DONE', position: 'a3' },
] as const satisfies readonly { name: string; category: ColumnCategory; position: string }[];
