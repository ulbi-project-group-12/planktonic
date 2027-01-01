import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import type { StandupAnswer, SubmitStandupAnswerRequest } from '@app/contracts';
import { StandupAnswerSchema } from '@app/contracts';
import type { MessageSendFacts } from '../../core/access/access.service.js';
import { OutboxService } from '../../core/outbox/outbox.service.js';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { removeMessageFromIndex } from '../ai/index/ai-chunk.repository.js';
import { messagePlainText } from '../messages/message-plain-text.js';
import { type MessageRow, MessagesRepository } from '../messages/messages.repository.js';
import { ThreadsRepository } from '../threads/threads.repository.js';
import { removeFromStandupSummaries } from './standup-summary-removal.repository.js';

const answerSelect = {
  runId: true,
  messageId: true,
  answers: true,
  messageVersion: true,
  createdAt: true,
  updatedAt: true,
  message: { select: { version: true, body: true, deletedAt: true } },
} as const;

export type StandupAnswerRow = Prisma.StandupAnswerGetPayload<{ select: typeof answerSelect }>;

/**
 * A row whose message is deleted is no answer. Deleting a message removes its row, but an api
 * replica from before UL-373 (during a deploy, or after a rollback) deletes the message only.
 */
function live(row: StandupAnswerRow | null): StandupAnswerRow | null {
  return row?.message.deletedAt === null ? row : null;
}

/** The answer as the api returns it: the row and the version of its message now. */
export function toStandupAnswer(row: StandupAnswerRow): StandupAnswer {
  return StandupAnswerSchema.parse({
    runId: row.runId,
    messageId: row.messageId,
    version: row.message.version,
    editedInThread: row.message.version !== row.messageVersion,
    answers: row.answers,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  });
}

/** Why the facts read under the locks no longer allow the answer. */
export type StandupAnswerRefusal =
  'project_hidden' | 'answer_forbidden' | 'unavailable' | 'send_forbidden';

export type SubmitAnswerResult =
  | { status: StandupAnswerRefusal | 'answer_changed' }
  /** `posted`: a new reply; `edited`: the own reply rewritten; `unchanged`: nothing was written. */
  | { status: 'posted' | 'edited' | 'unchanged'; answer: StandupAnswer; reply: MessageRow };

export interface SubmitAnswerInput {
  runId: string;
  channelId: string;
  rootId: string;
  userId: string;
  /** See `SubmitStandupAnswerRequestSchema`. */
  base: SubmitStandupAnswerRequest['base'];
  /** In the order of the run's questions. */
  answers: StandupAnswer['answers'];
  /** The message text built from `answers`. */
  body: string;
  judge: (facts: MessageSendFacts) => StandupAnswerRefusal | null;
}

export function sameAnswers(
  stored: StandupAnswer['answers'],
  sent: StandupAnswer['answers'],
): boolean {
  return (
    stored.length === sent.length &&
    stored.every(
      (answer, index) =>
        answer.questionId === sent[index]?.questionId && answer.text === sent[index].text,
    )
  );
}

/** Whether `base` names the answer that is stored: the same message, unchanged since. */
function seen(
  base: SubmitAnswerInput['base'],
  stored: { messageId: string; message: { version: number } } | null,
): boolean {
  if (base === null || stored === null) return base === null && stored === null;
  return (
    base.messageId.toLowerCase() === stored.messageId && base.version === stored.message.version
  );
}

/** Prisma access for standup answers (UL-373). */
@Injectable()
export class StandupAnswersRepository {
  constructor(
    private readonly prisma: PrismaService,
    private readonly messages: MessagesRepository,
    private readonly threads: ThreadsRepository,
    private readonly outbox: OutboxService,
  ) {}

  async findAnswer(runId: string, userId: string): Promise<StandupAnswerRow | null> {
    const row = await this.prisma.standupAnswer.findUnique({
      where: { runId_userId: { runId, userId } },
      select: answerSelect,
    });
    return live(row);
  }

  /**
   * Writes the reply in the day's thread and the answer row behind it, in one transaction.
   *
   * The send facts are read under row locks first, the channel row before the others, as in every send,
   * edit and delete of a message. That lock also serializes two submits of one member (two tabs, a
   * double click): the second one reads the row the first committed and takes the edit path. The
   * unique `(run_id, user_id)` stays as the database's own guard.
   */
  submit(input: SubmitAnswerInput): Promise<SubmitAnswerResult> {
    const { runId, channelId, rootId, userId, answers, body, base } = input;
    const bodyText = messagePlainText(body);
    return this.prisma.$transaction(async (tx): Promise<SubmitAnswerResult> => {
      const facts = await this.messages.readSendFacts(tx, channelId, userId);
      if (facts === null) return { status: 'unavailable' };
      const refusal = input.judge(facts);
      if (refusal !== null) return { status: refusal };

      const row = await tx.standupAnswer.findUnique({
        where: { runId_userId: { runId, userId } },
        select: answerSelect,
      });
      const existing = live(row);
      // The same answer once more (two sends at once): whatever it was based on, there is nothing
      // to write. The service answers an ordinary resend before it gets here.
      if (existing !== null && existing.message.body === body) {
        const answer = toStandupAnswer(existing);
        if (sameAnswers(answer.answers, answers)) {
          const reply = await tx.message.findUniqueOrThrow({ where: { id: existing.messageId } });
          return { status: 'unchanged', answer, reply };
        }
      }
      if (!seen(base, existing)) return { status: 'answer_changed' };

      if (existing !== null) {
        const reply = await tx.message.update({
          where: { id: existing.messageId },
          data: { body, bodyText, editedAt: new Date(), version: { increment: 1 } },
        });
        const saved = await tx.standupAnswer.update({
          where: { runId_userId: { runId, userId } },
          data: { answers, messageVersion: reply.version },
          select: answerSelect,
        });
        // The old text leaves the AI search index now, as with any edit (UL-389), and the job builds
        // the chunk of the new one (UL-392).
        await removeMessageFromIndex(tx, reply.id);
        await removeFromStandupSummaries(tx, reply.id);
        await this.outbox.add(tx, 'ai.index.standup_answer', { messageId: reply.id });
        return { status: 'edited', answer: toStandupAnswer(saved), reply };
      }

      // No answer yet: a new reply. A row left by a deleted message gives way to it.
      if (row !== null) {
        await tx.standupAnswer.delete({ where: { runId_userId: { runId, userId } } });
        await removeFromStandupSummaries(tx, row.messageId);
      }
      const inserted = await this.threads.insertReplyIn(tx, {
        channelId,
        rootId,
        authorId: userId,
        clientMsgId: randomUUID(),
        body,
        bodyText,
        kind: 'STANDUP',
      });
      if (inserted.status !== 'created') return { status: 'unavailable' };
      const messageId = inserted.row.id;
      const saved = await tx.standupAnswer.create({
        data: { runId, userId, messageId, answers, messageVersion: inserted.row.version },
        select: answerSelect,
      });
      await this.outbox.add(tx, 'ai.index.standup_answer', { messageId });
      return { status: 'posted', answer: toStandupAnswer(saved), reply: inserted.row };
    });
  }
}
