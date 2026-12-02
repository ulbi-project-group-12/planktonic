import type { ColumnCategory } from '../../generated/prisma/client.js';

/**
 * Display names are seeded data, not the invariant: code looks columns up by category. Keep the
 * four base rows in one place so project creation, task creation fallback and the dev seed agree.
 */
export const BASE_BOARD_COLUMNS = [
  { name: 'To do', category: 'TODO' },
  { name: 'In progress', category: 'IN_PROGRESS' },
  { name: 'Review', category: 'REVIEW' },
  { name: 'Done', category: 'DONE' },
] as const satisfies readonly { name: string; category: ColumnCategory }[];
