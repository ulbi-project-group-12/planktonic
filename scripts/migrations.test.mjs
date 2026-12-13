// Tests for scripts/migrations.mjs (UL-582). Run: `pnpm test:root`.
//
// The rules are checked directly; `new` and `check` also run as a CLI against throwaway repos.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  MIGRATIONS_DIR,
  checkMigrations,
  createMigration,
  nextStamp,
  normalizeName,
  parseNameStatus,
  stampOf,
} from './migrations.mjs';

const scriptPath = join(dirname(fileURLToPath(import.meta.url)), 'migrations.mjs');
const NOW = new Date(Date.UTC(2026, 11, 11, 22, 5, 9));

/** @type {string[]} */
const fixtures = [];
after(() => {
  for (const dir of fixtures) rmSync(dir, { recursive: true, force: true });
});

/** @param {string[]} base @param {string[]} head @param {string[]} [noSql] */
function check(base, head, noSql = []) {
  return checkMigrations({ base, head, hasSql: (f) => !noSql.includes(f), now: NOW });
}

describe('stamps and names', () => {
  it('formats the UTC time as YYYYMMDDHHMMSS', () => {
    assert.equal(stampOf(NOW), '20261211220509');
  });

  it('uses now when everything is older', () => {
    assert.equal(nextStamp(['20261211140000_a', 'migration_lock.toml'], NOW), '20261211220509');
  });

  it('goes one second past a newest folder that is not older than now', () => {
    assert.equal(nextStamp(['20261211220509_a'], NOW), '20261211220510');
    assert.equal(nextStamp(['20261231235959_a'], NOW), '20270101000000');
  });

  it('normalizes free-form names to snake_case', () => {
    assert.equal(normalizeName('Add push devices'), 'add_push_devices');
    assert.equal(normalizeName('pushDevices'), 'push_devices');
    assert.equal(normalizeName('  --two--factor-- '), 'two_factor');
  });
});

describe('checkMigrations', () => {
  const base = ['20261210090000_a', '20261210090000_b', '20261211140000_push_devices'];

  it('accepts a new folder after the newest on the base', () => {
    assert.deepEqual(check(base, [...base, '20261211220000_reactions']), []);
  });

  it('does not judge folders already on the base, shared stamps included', () => {
    assert.deepEqual(check(base, base), []);
  });

  it("accepts this repository's own migrations as a base, shared stamps included", () => {
    const real = readdirSync(join(dirname(scriptPath), '..', MIGRATIONS_DIR)).filter(
      (f) => f !== 'migration_lock.toml',
    );
    assert.ok(real.length > 0);
    // The real folders are stamped by the real clock, so they are judged against it: the fixed
    // NOW of the other cases would call every migration made after it "in the future".
    const now = new Date();
    const checkReal = (head) => checkMigrations({ base: real, head, hasSql: () => true, now });
    assert.deepEqual(checkReal(real), []);
    // A new migration stamped after all of them passes on top.
    const later = `${nextStamp(real, now)}_next_feature`;
    assert.deepEqual(checkReal([...real, later]), []);
  });

  it('rejects a folder that sorts before the newest on the base, with a rename command', () => {
    const [problem] = check(base, [...base, '20261211130000_reactions']);
    assert.match(problem ?? '', /not after 20261211140000_push_devices/);
    assert.match(
      problem ?? '',
      new RegExp(
        `git mv ${MIGRATIONS_DIR}/20261211130000_reactions ${MIGRATIONS_DIR}/20261211220509_reactions`,
      ),
    );
  });

  it('rejects a folder equal to the newest stamp on the base', () => {
    const problems = check(base, [...base, '20261211140000_reactions']);
    assert.equal(problems.length, 1);
    assert.match(problems[0] ?? '', /not after/);
    assert.match(problems[0] ?? '', /stamp is shared with 20261211140000_push_devices/);
  });

  it('rejects two new folders with the same stamp, and gives each a distinct new stamp', () => {
    const problems = check(base, [...base, '20261211150000_x', '20261211150000_y']);
    assert.equal(problems.length, 2);
    assert.match(problems[0] ?? '', /20261211220509_x/);
    assert.match(problems[1] ?? '', /20261211220510_y/);
  });

  it('rejects a name already used by another migration', () => {
    const [problem] = check(base, [...base, '20261211220000_push_devices']);
    assert.match(problem ?? '', /name is shared with 20261211140000_push_devices/);
    assert.match(problem ?? '', /_push_devices_2$/);
  });

  it('suggests a name suffix that no other migration uses', () => {
    const head = [...base, '20261211150000_push_devices_2', '20261211220000_push_devices'];
    const problems = check(base, head);
    assert.match(problems.at(-1) ?? '', /_push_devices_3$/);
  });

  it('rejects edits, deletions and renames inside a folder already on the base', () => {
    const problems = checkMigrations({
      base,
      head: base,
      hasSql: () => true,
      now: NOW,
      changed: parseNameStatus(
        [
          `M\t${MIGRATIONS_DIR}/20261210090000_a/migration.sql`,
          `D\t${MIGRATIONS_DIR}/20261210090000_b/migration.sql`,
          `R100\t${MIGRATIONS_DIR}/20261211140000_push_devices/migration.sql\t${MIGRATIONS_DIR}/20261211220000_push_devices/migration.sql`,
          `M\t${MIGRATIONS_DIR}/migration_lock.toml`,
          `A\t${MIGRATIONS_DIR}/20261211220500_new/migration.sql`,
        ].join('\n'),
      ),
    });
    assert.equal(problems.length, 3);
    assert.match(problems[0] ?? '', /^20261210090000_a: this change modifies migration\.sql/);
    assert.match(problems[1] ?? '', /^20261210090000_b: this change deletes migration\.sql/);
    assert.match(problems[2] ?? '', /^20261211140000_push_devices: this change renames/);
  });

  it('rejects a stamp from the future', () => {
    const [problem] = check(base, [...base, '20271231000000_later']);
    assert.match(problem ?? '', /in the future/);
  });

  it('allows a few minutes of clock skew', () => {
    assert.deepEqual(check(base, [...base, '20261211221000_soon']), []);
  });

  it('rejects a badly named folder', () => {
    const [problem] = check(base, [...base, '2026-12-11_Add-Thing']);
    assert.match(problem ?? '', /not a <YYYYMMDDHHMMSS>_<snake_case_name> folder/);
    assert.match(problem ?? '', /20261211220509_add_thing/);
  });

  it('rejects a folder with no migration.sql', () => {
    const folder = '20261211220000_empty';
    assert.deepEqual(check(base, [...base, folder], [folder]), [`${folder}: has no migration.sql`]);
  });
});

/** @param {string} cwd @param {string[]} args */
function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

/** A repo with a migrations dir holding `folders`. @param {string[]} folders */
function repo(folders) {
  const dir = mkdtempSync(join(tmpdir(), 'migrations-'));
  fixtures.push(dir);
  git(dir, ['init', '-q', '-b', 'main']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  git(dir, ['config', 'user.name', 'test']);
  git(dir, ['config', 'commit.gpgsign', 'false']);
  for (const f of folders) add(dir, f);
  writeFileSync(join(dir, MIGRATIONS_DIR, 'migration_lock.toml'), 'provider = "postgresql"\n');
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-qm', 'base']);
  return dir;
}

/** @param {string} dir @param {string} folder */
function add(dir, folder) {
  mkdirSync(join(dir, MIGRATIONS_DIR, folder), { recursive: true });
  writeFileSync(join(dir, MIGRATIONS_DIR, folder, 'migration.sql'), 'SELECT 1;\n');
}

/** Runs the CLI as the copy inside `dir`, so its repo root is `dir`. @param {string} dir */
function cli(dir, /** @type {string[]} */ args) {
  mkdirSync(join(dir, 'scripts'), { recursive: true });
  writeFileSync(join(dir, 'scripts', 'migrations.mjs'), readFileSync(scriptPath));
  return spawnSync(process.execPath, [join(dir, 'scripts', 'migrations.mjs'), ...args], {
    cwd: dir,
    encoding: 'utf8',
  });
}

describe('CLI', () => {
  it('new creates <now>_<name>/migration.sql after the existing folders', () => {
    const dir = repo(['20261112211458_init']);
    const run = cli(dir, ['new', 'Add', 'reactions']);
    assert.equal(run.status, 0, run.stderr);
    const created = readdirSync(join(dir, MIGRATIONS_DIR)).filter((f) =>
      f.endsWith('_add_reactions'),
    );
    assert.equal(created.length, 1);
    assert.match(created[0] ?? '', /^\d{14}_add_reactions$/);
    assert.ok((created[0] ?? '') > '20261112211458_init');
    assert.equal(
      readFileSync(join(dir, MIGRATIONS_DIR, created[0] ?? '', 'migration.sql'), 'utf8'),
      '-- add_reactions\n',
    );
  });

  it('new refuses an empty name', () => {
    const dir = repo(['20261112211458_init']);
    assert.equal(cli(dir, ['new', '---']).status, 2);
  });

  it('createMigration never reuses an existing stamp', () => {
    const dir = repo(['20261211220509_a']);
    const path = createMigration(dir, 'b', NOW);
    assert.match(path, /20261211220510_b[/\\]migration\.sql$/);
  });

  it('check passes a branch whose migration sorts last', () => {
    const dir = repo(['20261112211458_init']);
    add(dir, '20261113000000_next');
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-qm', 'next']);
    const run = cli(dir, ['check', 'HEAD^1', 'HEAD']);
    assert.equal(run.status, 0, run.stderr);
  });

  it('check fails a migration that sorts before the base, with an annotation', () => {
    const dir = repo(['20261112211458_init', '20261120000000_later']);
    add(dir, '20261115000000_older');
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-qm', 'older']);
    const run = cli(dir, ['check', 'HEAD^1']);
    assert.equal(run.status, 1);
    assert.match(run.stderr, /::error title=Migration name::20261115000000_older/);
    assert.match(run.stderr, /git mv apps\/api\/prisma\/migrations\/20261115000000_older /);
    assert.match(run.stderr, /pnpm db:new/);
  });

  it('check passes a change that touches no migration', () => {
    const dir = repo(['20261112211458_init']);
    writeFileSync(join(dir, 'README.md'), 'x\n');
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-qm', 'docs']);
    const run = cli(dir, ['check', 'HEAD^1', 'HEAD']);
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /Migrations OK/);
  });

  for (const [label, change] of /** @type {const} */ ([
    ['edits', 'modifies'],
    ['deletes', 'deletes'],
    ['renames', 'renames'],
  ])) {
    it(`check fails a change that ${label} a migration already on the base`, () => {
      const dir = repo(['20261112211458_init', '20261113000000_next']);
      const folder = join(dir, MIGRATIONS_DIR, '20261113000000_next');
      if (label === 'edits') writeFileSync(join(folder, 'migration.sql'), 'SELECT 2;\n');
      if (label === 'deletes') rmSync(folder, { recursive: true });
      if (label === 'renames')
        git(dir, ['mv', folder, join(dir, MIGRATIONS_DIR, '20261114000000_next')]);
      git(dir, ['add', '-A']);
      git(dir, ['commit', '-qm', label]);
      const run = cli(dir, ['check', 'HEAD^1']);
      assert.equal(run.status, 1);
      assert.match(
        run.stderr,
        new RegExp(`20261113000000_next: this change ${change} migration\\.sql`),
      );
    });
  }

  it('check does not blame a branch behind the base for its newer migrations', () => {
    const dir = repo(['20261112211458_init']);
    git(dir, ['switch', '-qc', 'feature']);
    writeFileSync(join(dir, 'README.md'), 'x\n');
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-qm', 'feature work']);
    git(dir, ['switch', '-q', 'main']);
    add(dir, '20261113000000_on_main');
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-qm', 'main moves on']);
    git(dir, ['switch', '-q', 'feature']);
    const run = cli(dir, ['check', 'main']);
    assert.equal(run.status, 0, run.stderr);
  });

  it('check fails a new folder that has no migration.sql', () => {
    const dir = repo(['20261112211458_init']);
    mkdirSync(join(dir, MIGRATIONS_DIR, '20261113000000_bare'));
    writeFileSync(join(dir, MIGRATIONS_DIR, '20261113000000_bare', 'notes.md'), 'x\n');
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-qm', 'bare']);
    const run = cli(dir, ['check', 'HEAD^1']);
    assert.equal(run.status, 1);
    assert.match(run.stderr, /20261113000000_bare: has no migration\.sql/);
  });
});
