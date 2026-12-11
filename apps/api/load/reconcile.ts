// Reconciliation of a load run (UL-426): what was sent, what the database holds and what every
// client received, compared by `clientMsgId`. Pure functions, so the rules are unit-tested
// without a stack. Socket.IO delivers at most once and never replays on reconnect, so loss and
// duplicates are counted here, at the application level (architecture §4.3, §4.4).

/** One message a client sent and the server accepted. */
export interface SentMessage {
  clientMsgId: string;
  /** Index of the sending client. */
  sender: number;
  /** `performance.now()` when the accepted attempt started. */
  sentAt: number;
}

/** One `message:new` a client received for the load channel. */
export interface Receipt {
  clientMsgId: string;
  seq: bigint;
  /** `performance.now()` when the event arrived. */
  receivedAt: number;
}

export interface ClientReceipts {
  index: number;
  instanceId: string;
  receipts: readonly Receipt[];
}

/** A row of the channel after the baseline, as the REST history returns it. */
export interface StoredMessage {
  clientMsgId: string;
  seq: bigint;
}

export interface ClientReport {
  index: number;
  instanceId: string;
  /** Distinct sent messages this client got. */
  received: number;
  lost: number;
  duplicates: number;
  /** Events whose `seq` was not greater than the previous one this client got. */
  outOfOrder: number;
}

export interface LoadReport {
  sent: number;
  /** Sent messages found in the database. */
  stored: number;
  /** Sent but not in the database. */
  missingInDb: number;
  /** Rows with the same `clientMsgId` more than once. */
  duplicatesInDb: number;
  /** Rows after the baseline that nobody in this run sent (other traffic). */
  foreignInDb: number;
  /** Holes in `seq` after the baseline. */
  seqGaps: number;
  clients: ClientReport[];
  /** Clients per instance id. */
  instances: Record<string, number>;
  lost: number;
  duplicates: number;
  outOfOrder: number;
  /** Send → `message:new`, over every receipt of every client, in ms. */
  latency: { p50: number; p95: number; max: number; samples: number };
}

/** Nearest-rank percentile (`p` in 0..100); 0 for no values. */
export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) {
    return 0;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.min(sorted.length, Math.max(1, Math.ceil((p / 100) * sorted.length)));
  return sorted[rank - 1] ?? 0;
}

export function reconcile(
  sent: readonly SentMessage[],
  stored: readonly StoredMessage[],
  clients: readonly ClientReceipts[],
  baselineSeq: bigint,
): LoadReport {
  const sentById = new Map(sent.map((message) => [message.clientMsgId, message]));

  const storedIds = new Map<string, number>();
  for (const row of stored) {
    storedIds.set(row.clientMsgId, (storedIds.get(row.clientMsgId) ?? 0) + 1);
  }
  let duplicatesInDb = 0;
  for (const count of storedIds.values()) {
    duplicatesInDb += count - 1;
  }
  const storedOurs = [...storedIds.keys()].filter((id) => sentById.has(id)).length;
  const foreignInDb = [...storedIds.keys()].filter((id) => !sentById.has(id)).length;

  const seqs = [...new Set(stored.map((row) => row.seq))].sort((a, b) => (a < b ? -1 : 1));
  let seqGaps = 0;
  let expected = baselineSeq + 1n;
  for (const seq of seqs) {
    if (seq > expected) {
      seqGaps += Number(seq - expected);
    }
    expected = seq + 1n;
  }

  const latencies: number[] = [];
  const instances: Record<string, number> = {};
  const clientReports = clients.map((client): ClientReport => {
    instances[client.instanceId] = (instances[client.instanceId] ?? 0) + 1;
    const seen = new Set<string>();
    let duplicates = 0;
    let outOfOrder = 0;
    let lastSeq: bigint | null = null;
    for (const receipt of client.receipts) {
      const origin = sentById.get(receipt.clientMsgId);
      if (!origin) {
        continue; // someone else's message in the same channel
      }
      if (seen.has(receipt.clientMsgId)) {
        duplicates += 1;
        continue;
      }
      seen.add(receipt.clientMsgId);
      if (lastSeq !== null && receipt.seq <= lastSeq) {
        outOfOrder += 1;
      }
      lastSeq = receipt.seq;
      latencies.push(receipt.receivedAt - origin.sentAt);
    }
    return {
      index: client.index,
      instanceId: client.instanceId,
      received: seen.size,
      lost: sentById.size - seen.size,
      duplicates,
      outOfOrder,
    };
  });

  const sum = (pick: (client: ClientReport) => number) =>
    clientReports.reduce((total, client) => total + pick(client), 0);

  return {
    sent: sentById.size,
    stored: storedOurs,
    missingInDb: sentById.size - storedOurs,
    duplicatesInDb,
    foreignInDb,
    seqGaps,
    clients: clientReports,
    instances,
    lost: sum((client) => client.lost),
    duplicates: sum((client) => client.duplicates),
    outOfOrder: sum((client) => client.outOfOrder),
    latency: {
      p50: percentile(latencies, 50),
      p95: percentile(latencies, 95),
      max: latencies.length === 0 ? 0 : Math.max(...latencies),
      samples: latencies.length,
    },
  };
}

/** Problems that fail the run; empty means a clean run. */
export function failures(report: LoadReport, expectedInstances: number): string[] {
  const problems: string[] = [];
  const check = (failed: boolean, problem: string) => {
    if (failed) {
      problems.push(problem);
    }
  };
  check(report.sent === 0, 'nothing was sent');
  check(
    report.missingInDb > 0,
    `${String(report.missingInDb)} sent messages are not in the database`,
  );
  check(
    report.duplicatesInDb > 0,
    `${String(report.duplicatesInDb)} duplicate rows in the database`,
  );
  check(report.seqGaps > 0, `${String(report.seqGaps)} gaps in seq`);
  check(report.lost > 0, `${String(report.lost)} messages lost across clients`);
  check(report.duplicates > 0, `${String(report.duplicates)} duplicate deliveries`);
  check(report.outOfOrder > 0, `${String(report.outOfOrder)} deliveries out of seq order`);
  const counts = Object.values(report.instances);
  if (counts.length !== expectedInstances) {
    problems.push(
      `clients sat on ${String(counts.length)} instances, expected ${String(expectedInstances)}`,
    );
  } else if (Math.max(...counts) - Math.min(...counts) > 1) {
    problems.push(`clients are not split evenly: ${JSON.stringify(report.instances)}`);
  }
  return problems;
}

/** The printed summary. */
export function formatReport(report: LoadReport): string {
  const lines = [
    `sent:             ${String(report.sent)}`,
    `in database:      ${String(report.stored)} (missing ${String(report.missingInDb)}, duplicate rows ${String(report.duplicatesInDb)}, foreign ${String(report.foreignInDb)}, seq gaps ${String(report.seqGaps)})`,
    `instances:        ${Object.entries(report.instances)
      .map(([id, count]) => `${id}=${String(count)}`)
      .join(', ')}`,
    `lost:             ${String(report.lost)}`,
    `duplicates:       ${String(report.duplicates)}`,
    `out of order:     ${String(report.outOfOrder)}`,
    `send → message:new: p50 ${report.latency.p50.toFixed(1)} ms, p95 ${report.latency.p95.toFixed(1)} ms, max ${report.latency.max.toFixed(1)} ms (${String(report.latency.samples)} receipts)`,
    '',
    'client  instance          received  lost  dup  order',
  ];
  for (const client of report.clients) {
    lines.push(
      [
        String(client.index + 1).padStart(6),
        client.instanceId.padEnd(16),
        String(client.received).padStart(9),
        String(client.lost).padStart(5),
        String(client.duplicates).padStart(4),
        String(client.outOfOrder).padStart(6),
      ].join('  '),
    );
  }
  return lines.join('\n');
}
