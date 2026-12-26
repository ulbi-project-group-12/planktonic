// node --test --test-reporter=tap scripts/staging-green.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { notGreen } from './staging-green.mjs';

const required = ['lint', 'e2e-changes', 'e2e', 'e2e-multi'].map((context) => ({
  context,
  app: '1',
}));

/** Check runs as [name, result] pairs; `lint` passed unless a pair says otherwise. */
function reasons(...pairs) {
  const all = pairs.some(([name]) => name === 'lint') ? pairs : [['lint', 'success'], ...pairs];
  return notGreen(
    required,
    all.map(([name, result]) => ({ name, result, app: '1' })),
  );
}

const gate = ['e2e-changes', 'success'];
const e2e = ['e2e', 'success'];
const multi = ['e2e-multi', 'success'];

test('passes when the browser jobs passed', () => {
  assert.deepEqual(reasons(gate, e2e, multi), []);
});

test('passes when e2e-changes succeeded and the browser jobs were skipped', () => {
  assert.deepEqual(reasons(gate, ['e2e', 'skipped'], ['e2e-multi', 'skipped']), []);
});

test('passes a commit older than the browser jobs', () => {
  assert.deepEqual(reasons(), []);
});

test('refuses jobs skipped because e2e-changes did not succeed', () => {
  for (const result of ['failure', 'cancelled', 'in_progress']) {
    const skipped = [
      ['e2e', 'skipped'],
      ['e2e-multi', 'skipped'],
    ];
    assert.notDeepEqual(reasons(['e2e-changes', result], ...skipped), []);
  }
});

test('refuses a browser job that failed or did not finish, also next to a passed run', () => {
  for (const result of ['failure', 'cancelled', 'timed_out', 'queued', 'in_progress']) {
    assert.deepEqual(reasons(gate, e2e, ['e2e', result], multi), [`e2e: success, ${result}`]);
  }
});

test('passes when the parts of e2e passed, also next to a merge queue run that skipped them', () => {
  const shards = [
    ['e2e-shard (1)', 'success'],
    ['e2e-shard (2)', 'success'],
  ];
  const queue = [
    ['e2e-shard', 'skipped'],
    ['e2e', 'skipped'],
  ];
  assert.deepEqual(reasons(gate, ...shards, e2e, multi), []);
  assert.deepEqual(reasons(gate, ...queue, ...shards, e2e, multi), []);
});

test('passes when the parts of e2e were skipped with it', () => {
  const skipped = ['e2e-shard', 'e2e', 'e2e-multi'].map((name) => [name, 'skipped']);
  assert.deepEqual(reasons(gate, ...skipped), []);
});

test('refuses a part of e2e that failed or did not finish while the only e2e is a skipped one', () => {
  for (const result of ['failure', 'cancelled', 'timed_out', 'queued', 'in_progress']) {
    assert.deepEqual(
      reasons(
        gate,
        ['e2e', 'skipped'],
        ['e2e-shard (1)', 'success'],
        ['e2e-shard (2)', result],
        multi,
      ),
      [`e2e-shard: success, ${result}`],
    );
  }
});

test('refuses a skipped e2e once its parts ran', () => {
  assert.deepEqual(
    reasons(
      gate,
      ['e2e', 'skipped'],
      ['e2e-shard (1)', 'success'],
      ['e2e-shard (2)', 'success'],
      multi,
    ),
    ['e2e-shard ran, but e2e did not'],
  );
});

test('refuses a missing browser job when e2e-changes ran', () => {
  assert.deepEqual(reasons(gate, e2e), ['e2e-multi has no result']);
});

test('refuses another required check that did not pass', () => {
  assert.deepEqual(reasons(['lint', 'skipped'], gate, e2e, multi), ['lint did not pass']);
});

test('refuses a part of integration that failed or did not finish, also next to a passed run', () => {
  for (const result of ['failure', 'cancelled', 'timed_out', 'queued', 'in_progress']) {
    // The merge queue run of the commit passed; the push run has no `integration` yet.
    assert.deepEqual(
      reasons(
        gate,
        e2e,
        multi,
        ['integration', 'success'],
        ['integration-shard (1)', 'success'],
        ['integration-shard (2)', result],
      ),
      [`integration-shard: success, ${result}`],
    );
  }
});

test('judges the parts of integration that passed or were skipped', () => {
  const parts = [1, 2, 3].map((part) => [`integration-shard (${part})`, 'success']);
  assert.deepEqual(reasons(gate, e2e, multi, ...parts, ['integration', 'success']), []);
  assert.deepEqual(reasons(gate, e2e, multi, ['integration-shard', 'skipped']), []);
  assert.deepEqual(reasons(gate, e2e, multi, ...parts, ['integration', 'skipped']), [
    'integration-shard ran, but integration did not',
  ]);
});
