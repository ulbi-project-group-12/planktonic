// Tests for scripts/check-alerts.mjs (UL-429). Run: `pnpm test:root`. Docker-free: only the
// line scanner, the conventions and the generated Prometheus rules file.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

import {
  checkRule,
  durationSeconds,
  extractExpr,
  parseRules,
  prometheusImage,
  promRulesFile,
  recordName,
} from './check-alerts.mjs';

const GOOD = `apiVersion: 1
groups:
  - orgId: 1
    name: app
    folder: Alerts
    interval: 1m
    rules:
      # a comment
      - uid: demo-rule
        title: Demo
        condition: C
        data:
          - refId: A
            datasourceUid: prometheus
            model:
              refId: A
              expr: |-
                sum(rate(x_total{job="api"}[5m]))
                # a PromQL comment line
                / 2
          - refId: C
            datasourceUid: __expr__
            model:
              refId: C
              type: threshold
              expression: A
        for: 5m
        noDataState: OK
        execErrState: Error
        annotations:
          summary: Demo is high
          description: >-
            {{ printf "%.1f" .Values.A.Value }} is high.
          runbook_url: https://example.test/runbook#alerts
      - uid: second-rule
        title: Second
        expr: up == 0
`;

const exists = () => true;

/** The first rule of GOOD with one line replaced. */
function variant(/** @type {string} */ from, /** @type {string} */ to) {
  assert.ok(GOOD.includes(from), `fixture has ${from}`);
  return parseRules(GOOD.replace(from, to), 'rules-app.yml')[0];
}

describe('parseRules', () => {
  it('splits a file into rules by uid', () => {
    const rules = parseRules(GOOD, 'rules-app.yml');
    assert.deepEqual(
      rules.map((r) => [r.uid, r.line]),
      [
        ['demo-rule', 9],
        ['second-rule', 35],
      ],
    );
  });

  it('ends a rule at a line indented less than its dash', () => {
    const text =
      'groups:\n  - rules:\n      - uid: a\n        for: 5m\n  - name: next\n    for: 1m\n';
    const [rule] = parseRules(text, 'f.yml');
    assert.deepEqual(rule.body, ['        for: 5m']);
  });
});

describe('extractExpr', () => {
  it('joins a block scalar and keeps its `#` lines, which Grafana gets as part of the query', () => {
    const [rule] = parseRules(GOOD, 'f.yml');
    assert.equal(
      extractExpr(rule.body),
      'sum(rate(x_total{job="api"}[5m]))\n# a PromQL comment line\n/ 2',
    );
  });

  it('reads a one-line value', () => {
    const rules = parseRules(GOOD, 'f.yml');
    assert.equal(extractExpr(rules[1].body), 'up == 0');
  });

  it('returns undefined without a query', () => {
    assert.equal(extractExpr(['        for: 5m']), undefined);
  });
});

describe('durationSeconds', () => {
  for (const [value, seconds] of /** @type {const} */ ([
    ['5m', 300],
    ['90s', 90],
    ['1h30m', 5400],
  ])) {
    it(`reads ${value}`, () => assert.equal(durationSeconds(value), seconds));
  }
  for (const value of [undefined, '', '5', '5 m', '5d', 'abc']) {
    it(`rejects ${JSON.stringify(value)}`, () => assert.equal(durationSeconds(value), undefined));
  }
});

describe('checkRule', () => {
  it('accepts a rule that follows the conventions', () => {
    assert.deepEqual(checkRule(parseRules(GOOD, 'rules-app.yml')[0], exists), []);
  });

  /** @type {[string, string, string, RegExp][]} */
  const cases = [
    ['a short `for`', 'for: 5m', 'for: 1m', /at least 5m/],
    ['no `for`', '        for: 5m\n', '', /`for` missing/],
    ['no noDataState', '        noDataState: OK\n', '', /noDataState must be set/],
    ['no execErrState', '        execErrState: Error\n', '', /execErrState must be set/],
    ['another condition', 'condition: C', 'condition: A', /condition must be C/],
    ['no threshold', 'type: threshold', 'type: math', /threshold expression/],
    ['no summary', '          summary: Demo is high\n', '', /annotation summary missing/],
    [
      'no runbook',
      '          runbook_url: https://example.test/runbook#alerts\n',
      '',
      /runbook_url missing/,
    ],
    ['a `$` in an annotation', '.Values.A.Value', '$values.A.Value', /no `\$` in annotations/],
    ['HTML in the summary', 'Demo is high', 'Demo > high', /no <, > or & in summary/],
    ['an odd uid', 'uid: demo-rule', 'uid: Demo_Rule', /uid must be/],
    ['a `#` line in a folded query', 'expr: |-', 'expr: >-', /folded query/],
  ];
  for (const [name, from, to, expected] of cases) {
    it(`rejects ${name}`, () => {
      const errors = checkRule(variant(from, to), exists);
      assert.ok(
        errors.some((e) => expected.test(e)),
        `expected ${expected} in ${JSON.stringify(errors)}`,
      );
    });
  }

  it('asks for a unit test file per rule', () => {
    const errors = checkRule(parseRules(GOOD, 'rules-app.yml')[0], () => false);
    assert.deepEqual(errors, [
      'rules-app.yml:9 (demo-rule): no unit test infra/grafana/alerting-tests/demo-rule.test.yml',
    ]);
  });
});

describe('promRulesFile', () => {
  it('makes one recording rule per Grafana rule, the query indented under `expr: |`', () => {
    const text = promRulesFile([{ uid: 'demo-rule', expr: 'a\n/ b' }]);
    assert.equal(recordName('demo-rule'), 'grafana_rule:demo_rule');
    assert.match(text, /- record: grafana_rule:demo_rule\n {8}expr: \|\n {10}a\n {10}\/ b\n$/);
  });
});

describe('the repository', () => {
  it('takes promtool from the pinned Prometheus image', () => {
    const image = prometheusImage(readFileSync('compose.prod.observability.yml', 'utf8'));
    assert.match(image, /^prom\/prometheus:v[\d.]+@sha256:[0-9a-f]{64}$/);
  });

  it('has rules that follow the conventions', () => {
    const file = 'infra/grafana/provisioning/alerting/rules-app.yml';
    const rules = parseRules(readFileSync(file, 'utf8'), file);
    assert.ok(rules.some((r) => r.uid === 'api-5xx-share'));
    for (const rule of rules) assert.deepEqual(checkRule(rule), []);
  });
});
