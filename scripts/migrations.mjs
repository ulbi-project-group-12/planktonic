#!/usr/bin/env node
// Prisma migration names (UL-582). Node built-ins only, so CI runs it before any install.
//
//   node scripts/migrations.mjs new <name>
//     Creates apps/api/prisma/migrations/<UTC YYYYMMDDHHMMSS>_<name>/migration.sql from the
//     current time (`pnpm db:new <name>`, or `pnpm --filter @app/api db:new <name>`). If the
//     newest folder already sorts at or after now (a clock behind, or a hand-picked stamp), the
//     new one takes that stamp plus one second, so it still sorts last.
//
//   node scripts/migrations.mjs check <base> [<head>]
//     Fails when a migration folder that <head> (default HEAD) adds over <base>:
//       - is not named <14-digit stamp>_<snake_case name> or has no migration.sql,
//       - does not sort strictly after the newest folder in <base>,
//       - shares its stamp or its name with another folder,
//       - carries a stamp from the future.
//     It also fails when <head> modifies, deletes or renames anything inside a migration folder
//     that <base> already has (Prisma has applied it; its checksum must not change). The diff is
//     taken from the merge base of <base> and <head>, so a branch behind main is not blamed for
//     main's newer migrations. migration_lock.toml may change.
//     CI (the lint job) runs it with HEAD^1 HEAD: a pull request's merge commit, a merge queue
//     entry or a push to main, each against the commit it lands on. Locally:
//     `pnpm check:migrations` (against origin/main). Each failure prints the rename command.
//
// Folders already on <base> are never judged: main has a few shared stamps from before this
// check, and Prisma has applied them everywhere.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const MIGRATIONS_DIR = 'apps/api/prisma/migrations';

const FOLDER_RE = /^(\d{14})_([a-z0-9]+(?:_[a-z0-9]+)*)$/;
const NAME_RE = /^[a-z0-9]+(?:_[a-z0-9]+)*$/;
/** How far into the future a new stamp may be (clock skew between machines). */
const FUTURE_SLACK_MS = 15 * 60 * 1000;

/** @param {Date} date @returns {string} YYYYMMDDHHMMSS in UTC */
export function stampOf(date) {
  return date.toISOString().replace(/\D/g, '').slice(0, 14);
}

/** @param {string} stamp YYYYMMDDHHMMSS (UTC) @returns {Date} */
export function dateOf(stamp) {
  const [y, mo, d, h, mi, s] = [0, 4, 6, 8, 10, 12].map((at, i) =>
    Number(stamp.slice(at, i === 0 ? 4 : at + 2)),
  );
  return new Date(Date.UTC(y, mo - 1, d, h, mi, s));
}

/**
 * The stamp for a new migration: now, or one second after the newest existing folder when that
 * one already sorts at or after now.
 * @param {string[]} existing folder names
 * @param {Date} now
 */
export function nextStamp(existing, now) {
  let stamp = stampOf(now);
  const newest = existing
    .filter((f) => FOLDER_RE.test(f))
    .sort()
    .at(-1);
  if (newest && newest.slice(0, 14) >= stamp) {
    stamp = stampOf(new Date(dateOf(newest.slice(0, 14)).getTime() + 1000));
  }
  return stamp;
}

/**
 * Turns a free-form name into the snake_case Prisma uses ("Add push devices" -> add_push_devices).
 * @param {string} raw
 */
export function normalizeName(raw) {
  return raw
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

/**
 * One line of `git diff --name-status`: the status letter and the path it is about (for a rename
 * or copy, the old path).
 * @typedef {{ status: string, path: string }} Change
 */

/**
 * Parses `git diff --name-status` output.
 * @param {string} output
 * @returns {Change[]}
 */
export function parseNameStatus(output) {
  return output
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [status = '', path = ''] = line.split('\t');
      return { status: status.charAt(0), path };
    });
}

/**
 * Judges the folders `head` adds over `base`, and the changes to folders `base` already has.
 * @param {{ base: string[], head: string[], hasSql: (folder: string) => boolean, now: Date,
 *   changed?: Change[] }} input
 * @returns {string[]} one message per problem; empty when all is well
 */
export function checkMigrations({ base, head, hasSql, now, changed = [] }) {
  const baseSet = new Set(base);
  /** @type {string[]} */
  const problems = [];
  const verbs = /** @type {Record<string, string>} */ ({
    M: 'modifies',
    D: 'deletes',
    R: 'renames',
    T: 'changes the type of',
    A: 'adds',
  });
  for (const { status, path } of changed) {
    const rel = path.startsWith(`${MIGRATIONS_DIR}/`)
      ? path.slice(MIGRATIONS_DIR.length + 1)
      : path;
    const [folder, ...rest] = rel.split('/');
    if (!folder || rest.length === 0 || !baseSet.has(folder)) continue;
    problems.push(
      `${folder}: this change ${verbs[status] ?? 'changes'} ${rest.join('/')} in a migration ` +
        'that is already on main, and Prisma has applied it. Restore it ' +
        `(git checkout <base> -- ${MIGRATIONS_DIR}/${folder}) and put the change in a new ` +
        'migration: pnpm db:new <name>',
    );
  }
  const added = head.filter((f) => !baseSet.has(f)).sort();
  const newestBase =
    base
      .filter((f) => FOLDER_RE.test(f))
      .sort()
      .at(-1) ?? '';
  const limit = stampOf(new Date(now.getTime() + FUTURE_SLACK_MS));
  // A fresh stamp for every rename, one second apart, after everything in head.
  let fresh = nextStamp(head, now);
  /** @param {string} name */
  const renameTo = (name) => {
    const target = `${fresh}_${name}`;
    fresh = stampOf(new Date(dateOf(fresh).getTime() + 1000));
    return target;
  };

  // Every migration name in head, plus the ones suggested below, so no suggestion collides.
  const usedNames = new Set(head.map((f) => FOLDER_RE.exec(f)?.[2]).filter(Boolean));
  /** @param {string} name */
  const uniqueName = (name) => {
    let n = 2;
    while (usedNames.has(`${name}_${n}`)) n += 1;
    usedNames.add(`${name}_${n}`);
    return `${name}_${n}`;
  };
  for (const folder of added) {
    const match = FOLDER_RE.exec(folder);
    if (!match) {
      const name = normalizeName(folder.replace(/^[\d_-]+/, '')) || 'migration';
      problems.push(
        `${folder}: not a <YYYYMMDDHHMMSS>_<snake_case_name> folder. Rename it:\n` +
          `  git mv ${MIGRATIONS_DIR}/${folder} ${MIGRATIONS_DIR}/${renameTo(name)}`,
      );
      continue;
    }
    const [, stamp, name] = match;
    /** @type {string[]} */
    const why = [];
    if (stamp <= newestBase.slice(0, 14)) {
      why.push(`its stamp is not after ${newestBase}, the newest migration on the base`);
    }
    if (stamp > limit) {
      why.push(`its stamp ${stamp} is in the future (now is ${stampOf(now)} UTC)`);
    }
    const sameStamp = head.filter((f) => f !== folder && f.slice(0, 14) === stamp);
    if (sameStamp.length > 0) why.push(`its stamp is shared with ${sameStamp.join(', ')}`);
    const sameName = head.filter((f) => f !== folder && FOLDER_RE.exec(f)?.[2] === name);
    if (sameName.length > 0) why.push(`its name is shared with ${sameName.join(', ')}`);
    if (why.length > 0) {
      const target = sameName.length > 0 ? uniqueName(name) : name;
      problems.push(
        `${folder}: ${why.join('; ')}. Rename it with a stamp from now` +
          `${sameName.length > 0 ? ' and a unique name' : ''}:\n` +
          `  git mv ${MIGRATIONS_DIR}/${folder} ${MIGRATIONS_DIR}/${renameTo(target)}`,
      );
    }
    if (!hasSql(folder)) problems.push(`${folder}: has no migration.sql`);
  }
  return problems;
}

/** @param {string} root @param {string[]} args */
function git(root, args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8' });
}

/** Migration folders in a commit. @param {string} root @param {string} ref */
function foldersAt(root, ref) {
  return git(root, ['ls-tree', '-d', '--name-only', `${ref}:${MIGRATIONS_DIR}`])
    .split('\n')
    .filter(Boolean);
}

/** @param {string} root @param {string} name @param {Date} now */
export function createMigration(root, name, now) {
  const dir = join(root, MIGRATIONS_DIR);
  const existing = readdirSync(dir).filter((f) => statSync(join(dir, f)).isDirectory());
  const folder = `${nextStamp(existing, now)}_${name}`;
  const path = join(dir, folder, 'migration.sql');
  if (existsSync(join(dir, folder))) throw new Error(`${folder} already exists`);
  mkdirSync(join(dir, folder));
  writeFileSync(path, `-- ${name}\n`);
  return path;
}

/** @param {string[]} argv @param {string} root */
function main(argv, root) {
  const [command, ...rest] = argv;
  if (command === 'new') {
    const raw = rest.join(' ');
    const name = normalizeName(raw);
    if (!NAME_RE.test(name)) {
      console.error('Usage: pnpm db:new <name>, e.g. pnpm db:new add_push_devices');
      return 2;
    }
    if (name !== raw) console.log(`Name: ${name}`);
    const path = createMigration(root, name, new Date());
    console.log(`Created ${path.slice(root.length + 1)}`);
    console.log('Write the SQL there (or generate it with `prisma migrate diff`).');
    return 0;
  }
  if (command === 'check' && rest.length >= 1 && rest.length <= 2) {
    const [base, head = 'HEAD'] = rest;
    const headFolders = foldersAt(root, head);
    const forkPoint = git(root, ['merge-base', base, head]).trim();
    const changed = parseNameStatus(
      git(root, ['diff', '--name-status', '-M', forkPoint, head, '--', MIGRATIONS_DIR]),
    );
    const problems = checkMigrations({
      changed,
      base: foldersAt(root, base),
      head: headFolders,
      hasSql: (folder) =>
        git(root, ['ls-tree', '--name-only', `${head}:${MIGRATIONS_DIR}/${folder}`])
          .split('\n')
          .includes('migration.sql'),
      now: new Date(),
    });
    if (problems.length === 0) {
      console.log(`Migrations OK (${base}..${head}).`);
      return 0;
    }
    for (const problem of problems) {
      console.error(problem);
      console.error(`::error title=Migration name::${problem.replaceAll('\n', '%0A')}`);
    }
    console.error(
      'Create migrations only with `pnpm db:new <name>` (CONTRIBUTING "Database migrations"). ' +
        'After the rename, commit and push; the SQL inside does not change.',
    );
    return 1;
  }
  console.error('Usage: migrations.mjs new <name> | check <base> [<head>]');
  return 2;
}

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  process.exitCode = main(process.argv.slice(2), root);
}
