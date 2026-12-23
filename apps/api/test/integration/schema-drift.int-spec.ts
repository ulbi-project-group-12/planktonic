// The Prisma schema against the migrated database (UL-576). `prisma migrate diff` prints the SQL
// that would turn the database into the schema, which is what `prisma migrate dev` would put into
// the next migration. Read-only: it needs no shadow database and changes nothing.
//
// The diff is not empty: the objects that live only in raw SQL (ADR-0003) still show up there.
import { execFile } from 'node:child_process';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { PrismaPg } from '@prisma/adapter-pg';
import { describe, expect, it } from 'vitest';
import { PrismaClient } from '../../src/generated/prisma/client.js';

const API_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const SCHEMA = join(API_ROOT, 'prisma/schema');
const PRISMA_CLI = createRequire(import.meta.url).resolve('prisma/build/index.js');
const run = promisify(execFile);

const INDEX = 'messages_channel_id_seq_key';

async function diffScript(schema: string): Promise<string> {
  const { stdout } = await run(
    process.execPath,
    [PRISMA_CLI, 'migrate', 'diff', '--from-config-datasource', '--to-schema', schema, '--script'],
    { cwd: API_ROOT },
  );
  return stdout;
}

describe('prisma schema drift', () => {
  // The `where` of the schema must be spelled like this: another spelling reads as a change.
  it(`declares the predicate of ${INDEX} as Postgres stores it`, async () => {
    const adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL });
    const prisma = new PrismaClient({ adapter });
    try {
      const [index] = await prisma.$queryRaw<{ definition: string }[]>`
        SELECT pg_get_indexdef(${INDEX}::regclass) AS definition`;
      console.info(index?.definition);
      expect(index?.definition).toContain('WHERE (seq IS NOT NULL)');
    } finally {
      await prisma.$disconnect();
    }
  });

  it(`keeps the partial index ${INDEX}`, { timeout: 60_000 }, async () => {
    const script = await diffScript(SCHEMA);
    // For the PR and for whoever debugs a failure: what Prisma would still change.
    console.info(script);
    expect(script).not.toContain(INDEX);
  });

  // The control of the test above: the diff does see this index, so its silence means something.
  it(`plans to drop ${INDEX} without its declaration`, { timeout: 60_000 }, async () => {
    const copy = await mkdtemp(join(tmpdir(), 'schema-drift-'));
    try {
      await cp(SCHEMA, copy, { recursive: true });
      const model = join(copy, 'message.prisma');
      const declared = await readFile(model, 'utf8');
      const undeclared = declared.replace(/^ *@@unique\(\[channelId, seq\].*\n/m, '');
      expect(undeclared).not.toBe(declared);
      await writeFile(model, undeclared);

      const script = await diffScript(copy);
      console.info(script);
      expect(script).toContain(`DROP INDEX "${INDEX}"`);
    } finally {
      await rm(copy, { recursive: true, force: true });
    }
  });
});
