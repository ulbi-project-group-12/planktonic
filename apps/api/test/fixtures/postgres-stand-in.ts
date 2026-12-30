// A stand-in for the server that speaks enough of the Postgres protocol, so a unit test sees the
// errors the real Prisma client, driver adapter and pg pool give, without a database.
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';

/** What the stand-in answers to one statement: nothing found, or an SQLSTATE. */
export type Answer = 'ok' | { sqlstate: string };

export interface Statement {
  connection: number;
  sql: string;
  params: string[];
}

const int16 = (value: number) => {
  const buffer = Buffer.alloc(2);
  buffer.writeInt16BE(value);
  return buffer;
};
const int32 = (value: number) => {
  const buffer = Buffer.alloc(4);
  buffer.writeInt32BE(value);
  return buffer;
};
const text = (value: string) => Buffer.from(`${value}\0`);
const frame = (type: string, ...parts: Buffer[]) => {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from(type), int32(body.length + 4), body]);
};
/** One text column and no rows. */
const EMPTY_RESULT = Buffer.concat([
  frame('T', int16(1), text('id'), int32(0), int16(0), int32(25), int16(-1), int32(-1), int16(0)),
  frame('C', text('SELECT 0')),
]);

function bindParams(body: Buffer): string[] {
  let at = body.indexOf(0) + 1;
  at = body.indexOf(0, at) + 1;
  at += 2 + 2 * body.readInt16BE(at);
  const count = body.readInt16BE(at);
  at += 2;
  return Array.from({ length: count }, () => {
    const length = body.readInt32BE(at);
    const value = length < 0 ? '' : body.toString('utf8', at + 4, at + 4 + length);
    at += 4 + Math.max(0, length);
    return value;
  });
}

export class PostgresStandIn {
  readonly statements: Statement[] = [];
  answer: (statement: Statement) => Answer | Promise<Answer> = () => 'ok';
  private connections = 0;
  private readonly sockets = new Set<Socket>();

  private constructor(private readonly server: Server) {
    server.on('connection', (socket) => {
      this.serve(socket, (this.connections += 1));
    });
  }

  static async start(): Promise<PostgresStandIn> {
    const server = createServer();
    const standIn = new PostgresStandIn(server);
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    return standIn;
  }

  get url(): string {
    return `postgresql://u:p@127.0.0.1:${String((this.server.address() as AddressInfo).port)}/x`;
  }

  /** The statements in order, without their parameters. */
  sql(): string[] {
    return this.statements.map(({ sql }) => sql.trim());
  }

  get openConnections(): number {
    return this.sockets.size;
  }

  async stop(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    await new Promise((resolve) => {
      this.server.close(resolve);
    });
  }

  private serve(socket: Socket, connection: number): void {
    this.sockets.add(socket);
    socket.on('error', () => undefined);
    socket.on('close', () => this.sockets.delete(socket));
    let pending = Buffer.alloc(0);
    let started = false;
    let sql = '';
    let params: string[] = [];
    let status = 'I';
    let queue = Promise.resolve();

    const run = (statement: Statement, extended: boolean) => {
      queue = queue.then(async () => {
        this.statements.push(statement);
        const answer = await this.answer(statement);
        if (/^(COMMIT|ROLLBACK)/.test(statement.sql)) status = 'I';
        else if (statement.sql.startsWith('BEGIN')) status = 'T';
        else if (answer !== 'ok') status = 'E';
        const result =
          answer === 'ok'
            ? extended
              ? Buffer.concat([frame('1'), frame('2'), EMPTY_RESULT])
              : frame('C', text(statement.sql))
            : frame(
                'E',
                ...['SERROR', 'VERROR', `C${answer.sqlstate}`, 'Mrefused'].map(text),
                Buffer.from([0]),
              );
        socket.write(Buffer.concat([result, frame('Z', Buffer.from(status))]));
      });
    };

    socket.on('data', (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      for (;;) {
        const head = started ? 1 : 0;
        if (pending.length < head + 4) return;
        const end = head + pending.readInt32BE(head);
        if (pending.length < end) return;
        const type = started ? String.fromCharCode(pending[0]!) : 'startup';
        const body = pending.subarray(head + 4, end);
        pending = pending.subarray(end);
        if (type === 'startup') {
          started = true;
          socket.write(Buffer.concat([frame('R', int32(0)), frame('Z', Buffer.from('I'))]));
        } else if (type === 'Q') {
          run({ connection, sql: body.toString('utf8', 0, body.length - 1), params: [] }, false);
        } else if (type === 'P') {
          const from = body.indexOf(0) + 1;
          sql = body.toString('utf8', from, body.indexOf(0, from));
        } else if (type === 'B') {
          params = bindParams(body);
        } else if (type === 'S') {
          run({ connection, sql, params }, true);
        }
      }
    });
  }
}
