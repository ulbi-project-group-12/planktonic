import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import type { StandupAnswer, SubmitStandupAnswerRequest } from '@app/contracts';
import { StandupAnswerSchema } from '@app/contracts';
import type { MessageSendFacts } from '../../core/access/access.service.js';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { messagePlainText } from '../messages/message-plain-text.js';
import { type MessageRow, MessagesRepository } from '../messages/messages.repository.js';
import { ThreadsRepository } from '../threads/threads.repository.js';

const answerSelect = {
  runId: true,
  messageId: true,
  answers: true,
  messageVersion: true,
  createdAt: true,
  updatedAt: true,
  message: { select: { version: true, body: true } },
} as const;

export type StandupAnswerRow = Prisma.StandupAnswerGetPayload<{ select: typeof answerSelect }>;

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

function sameAnswers(stored: StandupAnswer['answers'], sent: StandupAnswer['answers']): boolean {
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
  ) {}

  findAnswer(runId: string, userId: string): Promise<StandupAnswerRow | null> {
    return this.prisma.standupAnswer.findUnique({
      where: { runId_userId: { runId, userId } },
      select: answerSelect,
    });
  }

  /**
   * Writes the reply in the day's thread and the answer row behind it, in one transaction.
   *
   * The send facts are read under row locks first, the channel row `FOR UPDATE`, as in every send,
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

      // A row means a live message: deleting the message deletes the row.
      const existing = await tx.standupAnswer.findUnique({
        where: { runId_userId: { runId, userId } },
        select: answerSelect,
      });
      // The same answer once more (a double click, a lost response): whatever it was based on,
      // there is nothing to write.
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
        return { status: 'edited', answer: toStandupAnswer(saved), reply };
      }

      // No answer yet: a new reply.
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
      return { status: 'posted', answer: toStandupAnswer(saved), reply: inserted.row };
    });
  }
}
