import { expect, it } from 'vitest';
import type { Prisma } from '../../generated/prisma/client.js';
import { lockManager } from './project-manager.repository.js';

it('locks the acting account before it reads the roles (UL-565)', async () => {
  const statements: string[] = [];
  const tx = {
    $queryRaw: (sql: TemplateStringsArray) => {
      statements.push(sql.join('?').replace(/\s+/g, ' ').trim());
      return Promise.resolve([]);
    },
  } as unknown as Prisma.TransactionClient;

  await lockManager(tx, { workspaceId: 'w', projectId: 'p', userId: 'u' }, () => true);

  expect(statements[0]).toBe('SELECT 1 FROM users WHERE id = ?::uuid FOR SHARE');
  expect(statements[1]).toContain('FROM workspace_members');
});
