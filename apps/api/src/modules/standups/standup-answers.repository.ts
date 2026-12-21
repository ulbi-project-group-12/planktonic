import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import type { StandupAnswer } from '@app/contracts';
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
  createdAt: true,
  updatedAt: true,
  message: { select: { deletedAt: true } },
} as const;

export type StandupAnswerRow = Prisma.StandupAnswerGetPayload<{ select: typeof answerSelect }>;

export function toStandupAnswer(row: Omit<StandupAnswerRow, 'message'>): StandupAnswer {
  return StandupAnswerSchema.parse({
    runId: row.runId,
    messageId: row.messageId,
    answers: row.answers,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  });
}

/** Why the facts read under the locks no longer allow the answer. */
export type StandupAnswerRefusal =
  'project_hidden' | 'answer_forbidden' | 'unavailable' | 'send_forbidden';

export type SubmitAnswerResult =
  | { status: StandupAnswerRefusal }
  /** `posted`: a new reply; `edited`: the own reply rewritten; `unchanged`: nothing was written. */
  | { status: 'posted' | 'edited' | 'unchanged'; answer: StandupAnswer; reply: MessageRow };

export interface SubmitAnswerInput {
  runId: string;
  channelId: string;
  rootId: string;
  userId: string;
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
    const { runId, channelId, rootId, userId, answers, body } = input;
    const bodyText = messagePlainText(body);
    return this.prisma.$transaction(async (tx): Promise<SubmitAnswerResult> => {
      const facts = await this.messages.readSendFacts(tx, channelId, userId);
      if (facts === null) return { status: 'unavailable' };
      const refusal = input.judge(facts);
      if (refusal !== null) return { status: refusal };

      const existing = await tx.standupAnswer.findUnique({
        where: { runId_userId: { runId, userId } },
        select: answerSelect,
      });
      if (existing !== null && existing.message.deletedAt === null) {
        const stored = await tx.message.findUniqueOrThrow({ where: { id: existing.messageId } });
        const answer = toStandupAnswer(existing);
        if (stored.body === body && sameAnswers(answer.answers, answers)) {
          return { status: 'unchanged', answer, reply: stored };
        }
        const reply = await tx.message.update({
          where: { id: stored.id },
          data: { body, bodyText, editedAt: new Date(), version: { increment: 1 } },
        });
        const saved = await tx.standupAnswer.update({
          where: { runId_userId: { runId, userId } },
          data: { answers },
          select: answerSelect,
        });
        return { status: 'edited', answer: toStandupAnswer(saved), reply };
      }

      // No answer yet, or its message was deleted: a new reply.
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
      const saved = await tx.standupAnswer.upsert({
        where: { runId_userId: { runId, userId } },
        create: { runId, userId, messageId, answers },
        update: { messageId, answers },
        select: answerSelect,
      });
      return { status: 'posted', answer: toStandupAnswer(saved), reply: inserted.row };
    });
  }
}
