// Check of the Grafana alert rules (UL-429). Run from the repo root: `pnpm check:alerts`.
// Runbook: docs/prod-compose.md, "Alerts".
//
// Two steps, for every rule of infra/grafana/provisioning/alerting/rules-*.yml:
//
// 1. Conventions (no Docker): a unique `uid`, the query as refId A and the threshold as the
//    condition C, `for` of at least 5m, an explicit `noDataState` and `execErrState`, a
//    `summary`, a `description` and a `runbook_url`, no `$` in annotations (Grafana expands
//    `$VAR` in provisioning files) and no `<`, `>` or `&` in summary or description (Telegram
//    parses messages as HTML). And a unit test file infra/grafana/alerting-tests/<uid>.test.yml.
// 2. Unit tests of the PromQL (skipped with --conventions-only): the query of every rule
//    becomes the Prometheus recording rule `grafana_rule:<uid, - as _>` in a generated
//    rules.yml, and `promtool test rules` runs each test file against it, with the promtool of
//    the Prometheus image pinned in compose.prod.observability.yml (in Docker, nothing to
//    install). The threshold itself (refId C) lives in Grafana and is not part of the test:
//    the tests check the value the threshold is compared with.
//
// Zero dependencies, so the rule files are read by a small line scanner, not a YAML parser. It
// understands the block style these files use (`expr: >-` followed by indented lines) and
// reports anything it cannot read as an error (fail closed). Tests: scripts/check-alerts.test.mjs.
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  globSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const RULES_GLOB = 'infra/grafana/provisioning/alerting/rules-*.yml';
export const TESTS_DIR = 'infra/grafana/alerting-tests';
const COMPOSE_FILE = 'compose.prod.observability.yml';
const MIN_FOR_SECONDS = 5 * 60;

const indentOf = (/** @type {string} */ line) => line.length - line.trimStart().length;
const isBlank = (/** @type {string} */ line) => line.trim() === '' || line.trim().startsWith('#');

/** The lines under a key: those indented deeper than it, blank and comment lines included. */
function childLines(/** @type {string[]} */ lines, /** @type {number} */ keyIndex) {
  const keyIndent = indentOf(lines[keyIndex]);
  const out = [];
  for (let i = keyIndex + 1; i < lines.length; i++) {
    if (!isBlank(lines[i]) && indentOf(lines[i]) <= keyIndent) break;
    out.push(lines[i]);
  }
  return out;
}

/** The value of `key:` on one line inside the rule (first match), without quotes. */
function scalar(/** @type {string[]} */ lines, /** @type {string} */ key) {
  const re = new RegExp(`^\\s*${key}:\\s*(.*?)\\s*$`);
  for (const line of lines) {
    const m = re.exec(line);
    if (m) return m[1].replace(/^(['"])(.*)\1$/, '$2');
  }
  return undefined;
}

/**
 * Splits a rules file into rules. Each rule starts at `- uid: <uid>` and ends before the next
 * one or at the first line indented less than its dash.
 * @param {string} text
 * @param {string} file
 */
export function parseRules(text, file) {
  const lines = text.split('\n');
  /** @type {{ file: string, uid: string, line: number, body: string[] }[]} */
  const rules = [];
  for (let i = 0; i < lines.length; i++) {
    const m = /^(\s*)- uid:\s*(\S+)\s*$/.exec(lines[i]);
    if (!m) continue;
    const dash = m[1].length;
    const body = [];
    let j = i + 1;
    for (; j < lines.length; j++) {
      if (/^\s*- uid:/.test(lines[j])) break;
      if (!isBlank(lines[j]) && indentOf(lines[j]) <= dash) break;
      body.push(lines[j]);
    }
    rules.push({ file, uid: m[2].replace(/^(['"])(.*)\1$/, '$2'), line: i + 1, body });
    i = j - 1;
  }
  return rules;
}

/** The `expr:` line of the rule and its value on that line (`>-`, `|`, a query, ...). */
function exprLine(/** @type {string[]} */ body) {
  const index = body.findIndex((line) => /^\s*expr:/.test(line));
  if (index === -1) return undefined;
  return { index, value: /^\s*expr:\s*(.*?)\s*$/.exec(body[index])?.[1] ?? '' };
}

/**
 * The PromQL of refId A: an `expr:` block scalar (`>-`, `>`, `|-`, `|`), joined with newlines
 * (whitespace means nothing to PromQL), or a one-line plain value.
 *
 * Inside a block scalar a line starting with `#` is text, not a YAML comment: Grafana receives it
 * as part of the query, where PromQL reads it as a comment up to the end of the line. It is kept
 * here, so promtool tests the query Grafana gets. In a literal block (`|`) that line stays a line
 * of its own; a folded block (`>`) joins it with the lines after it, so the comment would swallow
 * the rest of the query: checkRule rejects that (foldedComment), and joining with newlines here is
 * then the same query.
 * @param {string[]} body
 */
export function extractExpr(body) {
  const found = exprLine(body);
  if (!found) return undefined;
  if (/^[>|][-+]?$/.test(found.value)) {
    const text = childLines(body, found.index)
      .map((line) => line.trim())
      .join('\n')
      .trim();
    return text || undefined;
  }
  return found.value.replace(/^(['"])(.*)\1$/, '$2') || undefined;
}

/**
 * True when the query is a folded block scalar (`>`, `>-`) with a line starting with `#`: YAML
 * folds that line into the next ones, and PromQL then reads all of them as a comment.
 */
export function foldedComment(/** @type {string[]} */ body) {
  const found = exprLine(body);
  if (!found || !/^>[-+]?$/.test(found.value)) return false;
  return childLines(body, found.index).some((line) => line.trim().startsWith('#'));
}

/** Seconds of a Grafana duration such as `5m`, `90s` or `1h30m`; undefined if unreadable. */
export function durationSeconds(/** @type {string | undefined} */ value) {
  if (!value || !/^(\d+[smh])+$/.test(value)) return undefined;
  const units = /** @type {Record<string, number>} */ ({ s: 1, m: 60, h: 3600 });
  let total = 0;
  for (const [, n, unit] of value.matchAll(/(\d+)([smh])/g)) total += Number(n) * units[unit];
  return total;
}

/** The lines of the rule's `annotations:` block. */
function annotationLines(/** @type {string[]} */ body) {
  const index = body.findIndex((line) => /^\s*annotations:\s*$/.test(line));
  return index === -1 ? undefined : childLines(body, index);
}

/** Text of one annotation, single-line or a block scalar. */
function annotation(/** @type {string[]} */ lines, /** @type {string} */ key) {
  const index = lines.findIndex((line) => new RegExp(`^\\s*${key}:`).test(line));
  if (index === -1) return undefined;
  const value = new RegExp(`^\\s*${key}:\\s*(.*?)\\s*$`).exec(lines[index])?.[1] ?? '';
  if (/^[>|]-?$/.test(value)) return childLines(lines, index).join('\n').trim();
  return value.replace(/^(['"])(.*)\1$/, '$2');
}

/**
 * Convention errors of one rule, as messages; empty when it is fine.
 * @param {{ file: string, uid: string, line: number, body: string[] }} rule
 * @param {(path: string) => boolean} [fileExists]
 */
export function checkRule(rule, fileExists = existsSync) {
  const where = `${rule.file}:${rule.line} (${rule.uid})`;
  const errors = [];
  const { body } = rule;
  if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(rule.uid)) {
    errors.push(`${where}: uid must be lowercase letters, digits and '-', at most 40 characters`);
  }
  if (!extractExpr(body)) errors.push(`${where}: no PromQL query (expr) found`);
  if (foldedComment(body)) {
    errors.push(
      `${where}: a \`#\` line inside a folded query (expr: >-) is part of the query, and folding turns the rest into a PromQL comment; drop it, or use a literal block (expr: |-)`,
    );
  }
  if (!body.some((line) => /^\s*- refId: A\s*$/.test(line)))
    errors.push(`${where}: the query must be refId A`);
  if (scalar(body, 'condition') !== 'C')
    errors.push(`${where}: condition must be C (the threshold)`);
  if (!body.some((line) => /^\s*type: threshold\s*$/.test(line))) {
    errors.push(`${where}: refId C must be a threshold expression`);
  }
  const forValue = scalar(body, 'for');
  const forSeconds = durationSeconds(forValue);
  if (forSeconds === undefined)
    errors.push(`${where}: \`for\` missing or unreadable (${forValue ?? 'none'})`);
  else if (forSeconds < MIN_FOR_SECONDS)
    errors.push(`${where}: \`for\` is ${forValue}, at least 5m`);
  for (const key of ['noDataState', 'execErrState']) {
    if (!scalar(body, key)) errors.push(`${where}: ${key} must be set explicitly`);
  }
  const annotations = annotationLines(body);
  if (!annotations) {
    errors.push(`${where}: no annotations`);
  } else {
    for (const key of ['summary', 'description', 'runbook_url']) {
      if (!annotation(annotations, key)) errors.push(`${where}: annotation ${key} missing`);
    }
    if (annotations.some((line) => !line.trim().startsWith('#') && line.includes('$'))) {
      errors.push(`${where}: no \`$\` in annotations (Grafana expands $VAR); use .Values.A.Value`);
    }
    for (const key of ['summary', 'description']) {
      if (/[<>&]/.test(annotation(annotations, key) ?? '')) {
        errors.push(`${where}: no <, > or & in ${key} (Telegram reads HTML)`);
      }
    }
  }
  const testFile = `${TESTS_DIR}/${rule.uid}.test.yml`;
  if (!fileExists(testFile)) errors.push(`${where}: no unit test ${testFile}`);
  return errors;
}

/** Name of the recording rule that carries a Grafana rule's query in the promtool tests. */
export const recordName = (/** @type {string} */ uid) => `grafana_rule:${uid.replaceAll('-', '_')}`;

/**
 * Prometheus rules file with one recording rule per Grafana rule.
 * @param {{ uid: string, expr: string }[]} rules
 */
export function promRulesFile(rules) {
  const out = [
    '# Generated by scripts/check-alerts.mjs from the Grafana rules. Do not edit.',
    'groups:',
  ];
  out.push('  - name: grafana', '    interval: 1m', '    rules:');
  for (const { uid, expr } of rules) {
    out.push(`      - record: ${recordName(uid)}`, '        expr: |');
    for (const line of expr.split('\n')) out.push(`          ${line}`);
  }
  return `${out.join('\n')}\n`;
}

/** The image of the `prometheus` service in the compose file, digest included. */
export function prometheusImage(/** @type {string} */ composeText) {
  const m = /^\s*image:\s*(prom\/prometheus:\S+)/m.exec(composeText);
  if (!m) throw new Error(`no prom/prometheus image in ${COMPOSE_FILE}`);
  return m[1];
}

function main() {
  const conventionsOnly = process.argv.includes('--conventions-only');
  const files = globSync(RULES_GLOB).sort();
  const rules = files.flatMap((file) => parseRules(readFileSync(file, 'utf8'), file));
  const errors = [];
  if (rules.length === 0) errors.push(`no rules found in ${RULES_GLOB}`);
  const seen = new Set();
  for (const rule of rules) {
    if (seen.has(rule.uid)) errors.push(`${rule.file}:${rule.line}: duplicate uid ${rule.uid}`);
    seen.add(rule.uid);
    errors.push(...checkRule(rule));
  }
  for (const testFile of globSync(`${TESTS_DIR}/*.test.yml`)) {
    const uid = testFile.slice(TESTS_DIR.length + 1, -'.test.yml'.length);
    if (!seen.has(uid)) errors.push(`${testFile}: no rule with uid ${uid}`);
  }
  if (errors.length > 0) {
    for (const error of errors) console.error(`check-alerts: ${error}`);
    process.exit(1);
  }
  console.log(`check-alerts: ${rules.length} rule(s) follow the conventions`);
  if (conventionsOnly) return;

  const image = prometheusImage(readFileSync(COMPOSE_FILE, 'utf8'));
  const work = mkdtempSync(join(tmpdir(), 'check-alerts-'));
  try {
    writeFileSync(
      join(work, 'rules.yml'),
      promRulesFile(
        rules.map((rule) => ({
          uid: rule.uid,
          expr: /** @type {string} */ (extractExpr(rule.body)),
        })),
      ),
    );
    const tests = rules.map((rule) => `${rule.uid}.test.yml`);
    for (const test of tests) copyFileSync(join(TESTS_DIR, test), join(work, test));
    // promtool runs as `nobody` in the image: mkdtemp makes a 0700 directory, files follow umask.
    chmodSync(work, 0o755);
    for (const file of ['rules.yml', ...tests]) chmodSync(join(work, file), 0o644);
    const result = spawnSync(
      'docker',
      [
        'run',
        '--rm',
        '--network=none',
        '-v',
        `${work}:/work:ro`,
        '-w',
        '/work',
        '--entrypoint',
        'promtool',
        image,
        'test',
        'rules',
        ...tests,
      ],
      { stdio: 'inherit' },
    );
    if (result.error) throw result.error;
    if (result.status !== 0) {
      console.error('check-alerts: promtool test rules failed');
      process.exit(1);
    }
    console.log(`check-alerts: promtool unit tests passed for ${tests.length} rule(s)`);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main();
