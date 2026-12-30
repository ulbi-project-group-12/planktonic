// The rows of the eval workspace (UL-400), for the seed script and the integration spec. A second
// seed adds what is missing and changes nothing: after an edit of the chat, remove and seed again.

import { PrismaPg } from '@prisma/adapter-pg';
import { BASE_BOARD_COLUMNS } from '../../core/prisma/base-board-columns.js';
import { PrismaClient } from '../../generated/prisma/client.js';
import { EVAL_CHANNELS, EVAL_MESSAGES, EVAL_PROJECTS, evalMessageId } from './ai-eval-data.js';
import {
  evalId,
  EVAL_SLUG,
  EVAL_USERS,
  evalUserId,
  EVAL_WORKSPACE_ID,
  type EvalUser,
} from './ai-eval-ids.js';

const USERS = Object.keys(EVAL_USERS) as EvalUser[];
const workspaceId = EVAL_WORKSPACE_ID;

/** `[project, number, column, title, source message]` */
const TASKS = [
  [0, 1, 1, 'Фоновые задачи на BullMQ', 'queue-why'],
  [0, 2, 0, 'Черновики сообщений переживают перезагрузку', null],
  [1, 1, 3, 'Очистка старых образов после деплоя', 'deploy-root'],
  [1, 2, 0, 'Проверять восстановление бэкапа раз в квартал', 'backup'],
] as const;

export const openAiEvalDatabase = (connectionString: string): PrismaClient =>
  new PrismaClient({ adapter: new PrismaPg({ connectionString }) });

export async function seedAiEval(prisma: PrismaClient): Promise<void> {
  const skipDuplicates = true;
  await prisma.$transaction(
    async (tx) => {
      await tx.user.createMany({
        skipDuplicates,
        // No password hashes to '!', so nobody can sign in as them.
        data: USERS.map((user) => ({
          id: evalUserId(user),
          name: EVAL_USERS[user],
          email: `ai-eval-${user.toLowerCase()}@users.invalid`,
          passwordHash: '!',
          locale: 'ru',
          emailVerifiedAt: new Date(),
        })),
      });
      await tx.workspace.createMany({
        skipDuplicates,
        data: [{ id: workspaceId, name: 'AI eval', slug: EVAL_SLUG }],
      });
      await tx.workspaceMember.createMany({
        skipDuplicates,
        data: USERS.map((user) => ({
          workspaceId,
          userId: evalUserId(user),
          role: user === 'A' ? ('OWNER' as const) : ('MEMBER' as const),
        })),
      });
      await tx.project.createMany({
        skipDuplicates,
        data: EVAL_PROJECTS.map(({ id, key, name }) => ({
          id,
          workspaceId,
          key,
          name,
          taskSeq: TASKS.filter(([project]) => EVAL_PROJECTS[project].id === id).length,
        })),
      });
      await tx.projectMember.createMany({
        skipDuplicates,
        data: EVAL_PROJECTS.flatMap(({ id, members }) =>
          members.map((user) => ({
            projectId: id,
            userId: evalUserId(user),
            role: user === 'A' ? ('ADMIN' as const) : ('MEMBER' as const),
          })),
        ),
      });
      await tx.channel.createMany({
        skipDuplicates,
        data: EVAL_CHANNELS.map(({ id, name, type, projectId, messages }) => ({
          id,
          workspaceId,
          projectId,
          type,
          name,
          createdById: evalUserId('A'),
          lastSeq: BigInt(messages.filter(({ seq }) => seq !== null).length),
        })),
      });
      await tx.channelMember.createMany({
        skipDuplicates,
        data: EVAL_CHANNELS.flatMap(({ id, members }) =>
          members.map((user) => ({
            channelId: id,
            userId: evalUserId(user),
            role: user === 'A' ? ('ADMIN' as const) : ('MEMBER' as const),
          })),
        ),
      });
      // The messages of the feed first: a reply points at one of them.
      for (const replies of [false, true]) {
        await tx.message.createMany({
          skipDuplicates,
          data: EVAL_MESSAGES.filter(({ parentId }) => (parentId !== null) === replies).map(
            ({ id, channelId, author, text, standup, createdAt, seq, parentId, threadSeq }) => {
              const thread = EVAL_MESSAGES.filter((message) => message.parentId === id);
              return {
                id,
                channelId,
                authorId: evalUserId(author),
                clientMsgId: id,
                body: text,
                bodyText: text,
                kind: standup ? ('STANDUP' as const) : ('USER' as const),
                createdAt,
                seq,
                parentId,
                threadSeq,
                replyCount: thread.length,
                lastReplyAt: thread.at(-1)?.createdAt ?? null,
              };
            },
          ),
        });
      }

      await tx.boardColumn.createMany({
        skipDuplicates,
        data: EVAL_PROJECTS.flatMap(({ id }, project) =>
          BASE_BOARD_COLUMNS.map((column, index) => ({
            id: evalId('column', project * 10 + index),
            projectId: id,
            ...column,
          })),
        ),
      });
      await tx.task.createMany({
        skipDuplicates,
        data: TASKS.map(([project, number, column, title, source], index) => ({
          id: evalId('task', index + 1),
          projectId: EVAL_PROJECTS[project].id,
          number,
          title,
          authorId: evalUserId('A'),
          columnId: evalId('column', project * 10 + column),
          position: `a${String(number)}`,
          sourceMessageId: source === null ? null : evalMessageId(source),
        })),
      });
      // Two decisions about one thing: the second replaced the first.
      await tx.decision.createMany({
        skipDuplicates,
        data: [
          {
            id: evalId('decision', 1),
            projectId: EVAL_PROJECTS[0].id,
            title: 'Файлы храним в MinIO',
            body: 'MinIO рядом с базой, отдача по presigned URL.',
            authorId: evalUserId('B'),
            status: 'SUPERSEDED',
            sourceMessageId: evalMessageId('files-old'),
          },
          {
            id: evalId('decision', 2),
            projectId: EVAL_PROJECTS[0].id,
            title: 'Файлы храним в SeaweedFS',
            body: 'Тот же S3 API, community-версию MinIO перестали поддерживать.',
            authorId: evalUserId('B'),
            sourceMessageId: evalMessageId('files-new'),
            supersedesId: evalId('decision', 1),
            supersedeReason: 'MinIO community больше не поддерживается',
          },
        ],
      });

      // One standup day. Off, so that the worker posts nothing into the eval chat.
      const root = EVAL_MESSAGES.find(({ standup }) => standup);
      if (!root) throw new Error('The eval chat has no standup day');
      const questions = [{ id: evalId('standup', 9), text: 'Что сделано и что дальше?' }];
      await tx.standupConfig.createMany({
        skipDuplicates,
        data: [
          {
            id: evalId('standup', 1),
            projectId: EVAL_PROJECTS[0].id,
            channelId: root.channelId,
            questions,
            localTime: '10:00',
            days: [1, 2, 3, 4, 5],
            tz: 'UTC',
            enabled: false,
            updatedById: evalUserId('A'),
          },
        ],
      });
      await tx.standupRun.createMany({
        skipDuplicates,
        data: [
          {
            id: evalId('standup', 2),
            configId: evalId('standup', 1),
            localDate: root.createdAt.toISOString().slice(0, 10),
            questions,
            threadRootId: root.id,
          },
        ],
      });
      await tx.standupAnswer.createMany({
        skipDuplicates,
        data: EVAL_MESSAGES.filter(({ parentId }) => parentId === root.id).map((reply, index) => ({
          id: evalId('standup', 10 + index),
          runId: evalId('standup', 2),
          userId: evalUserId(reply.author),
          messageId: reply.id,
          answers: [{ questionId: questions[0]?.id, text: reply.text }],
          messageVersion: 1,
        })),
      });
    },
    { timeout: 60_000 },
  );
}

/**
 * Removes the eval workspace with everything in it, its users too. The index rows go with their
 * channels and the AI requests with the workspace; messages and tasks have to be deleted by hand, in
 * the order their references allow.
 */
export async function removeAiEval(prisma: PrismaClient): Promise<void> {
  const inWorkspace = { project: { workspaceId } };
  const messages = { channel: { workspaceId } };
  await prisma.$transaction(
    async (tx) => {
      await tx.standupConfig.deleteMany({ where: inWorkspace });
      await tx.task.deleteMany({ where: inWorkspace });
      await tx.decision.deleteMany({ where: { ...inWorkspace, supersedesId: { not: null } } });
      await tx.decision.deleteMany({ where: inWorkspace });
      await tx.message.deleteMany({ where: { ...messages, parentId: { not: null } } });
      await tx.message.deleteMany({ where: messages });
      await tx.channel.deleteMany({ where: { workspaceId } });
      await tx.project.deleteMany({ where: { workspaceId } });
      await tx.workspace.deleteMany({ where: { id: workspaceId } });
      await tx.user.deleteMany({ where: { id: { in: USERS.map(evalUserId) } } });
    },
    { timeout: 60_000 },
  );
}
