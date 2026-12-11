import { describe, expect, it } from 'vitest';
import {
  type ClientReceipts,
  failures,
  formatReport,
  percentile,
  reconcile,
  type SentMessage,
} from './reconcile.js';

const sent: SentMessage[] = [
  { clientMsgId: 'a', sender: 0, sentAt: 0 },
  { clientMsgId: 'b', sender: 1, sentAt: 10 },
  { clientMsgId: 'c', sender: 0, sentAt: 20 },
];
const stored = [
  { clientMsgId: 'a', seq: 11n },
  { clientMsgId: 'b', seq: 12n },
  { clientMsgId: 'c', seq: 13n },
];

function client(
  index: number,
  instanceId: string,
  ids: [string, bigint, number][],
): ClientReceipts {
  return {
    index,
    instanceId,
    receipts: ids.map(([clientMsgId, seq, receivedAt]) => ({ clientMsgId, seq, receivedAt })),
  };
}

const all = (index: number, instanceId: string) =>
  client(index, instanceId, [
    ['a', 11n, 5],
    ['b', 12n, 15],
    ['c', 13n, 25],
  ]);

describe('percentile', () => {
  it('uses the nearest rank', () => {
    const values = Array.from({ length: 100 }, (_, i) => i + 1);
    expect(percentile(values, 95)).toBe(95);
    expect(percentile(values, 50)).toBe(50);
    expect(percentile([7], 95)).toBe(7);
    expect(percentile([], 95)).toBe(0);
  });
});

describe('reconcile', () => {
  it('reports a clean run', () => {
    const report = reconcile(sent, stored, [all(0, 'api-1'), all(1, 'api-2')], 10n);
    expect(report).toMatchObject({
      sent: 3,
      stored: 3,
      missingInDb: 0,
      duplicatesInDb: 0,
      foreignInDb: 0,
      seqGaps: 0,
      lost: 0,
      duplicates: 0,
      outOfOrder: 0,
      instances: { 'api-1': 1, 'api-2': 1 },
    });
    expect(report.latency).toEqual({ p50: 5, p95: 5, max: 5, samples: 6 });
    expect(failures(report, 2)).toEqual([]);
    expect(formatReport(report)).toContain('p95 5.0 ms');
  });

  it('counts losses, duplicates and order per client', () => {
    const report = reconcile(
      sent,
      stored,
      [
        client(0, 'api-1', [
          ['a', 11n, 5],
          ['a', 11n, 6],
          ['c', 13n, 25],
        ]),
        client(1, 'api-2', [
          ['b', 12n, 15],
          ['a', 11n, 16],
          ['c', 13n, 25],
          ['zz', 14n, 30],
        ]),
      ],
      10n,
    );
    expect(report.clients).toEqual([
      { index: 0, instanceId: 'api-1', received: 2, lost: 1, duplicates: 1, outOfOrder: 0 },
      { index: 1, instanceId: 'api-2', received: 3, lost: 0, duplicates: 0, outOfOrder: 1 },
    ]);
    expect(failures(report, 2)).toEqual([
      '1 messages lost across clients',
      '1 duplicate deliveries',
      '1 deliveries out of seq order',
    ]);
  });

  it('checks the database: missing, duplicate rows, foreign rows and seq gaps', () => {
    const report = reconcile(
      sent,
      [
        { clientMsgId: 'a', seq: 11n },
        { clientMsgId: 'a', seq: 12n },
        { clientMsgId: 'x', seq: 15n },
      ],
      [all(0, 'api-1'), all(1, 'api-2')],
      10n,
    );
    expect(report).toMatchObject({
      stored: 1,
      missingInDb: 2,
      duplicatesInDb: 1,
      foreignInDb: 1,
      seqGaps: 2,
    });
  });

  it('fails when the clients sat on one instance or are split unevenly', () => {
    const one = reconcile(sent, stored, [all(0, 'api-1'), all(1, 'api-1')], 10n);
    expect(failures(one, 2)).toEqual(['clients sat on 1 instances, expected 2']);
    const uneven = reconcile(
      sent,
      stored,
      [all(0, 'api-1'), all(1, 'api-1'), all(2, 'api-1'), all(3, 'api-2')],
      10n,
    );
    expect(failures(uneven, 2)).toEqual(['clients are not split evenly: {"api-1":3,"api-2":1}']);
  });

  it('fails an empty run', () => {
    expect(failures(reconcile([], [], [all(0, 'api-1')], 0n), 1)).toEqual(['nothing was sent']);
  });
});
