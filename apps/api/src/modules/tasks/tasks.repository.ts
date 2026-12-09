import { Injectable } from '@nestjs/common';
import type { CreateTaskRequest } from '@app/contracts';
import { BASE_BOARD_COLUMNS } from '../../core/prisma/base-board-columns.js';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import {
  type ColumnCategory,
  type ProjectRole,
  type WsRole,
} from '../../generated/prisma/client.js';

export interface TaskRow {
  id: string;
  number: number;
  title: string;
  description: string;
  version: number;
  createdAt: Date;
  sourceMessageId: string | null;
  project: { key: string };
  author: { id: string; name: string };
  column: { category: ColumnCategory };
}

const taskInclude = {
  project: { select: { key: true } },
  author: { select: { id: true, name: true } },
  column: { select: { category: true } },
} as const;

/** Prisma access for project tasks (STACK §3.1). */
@Injectable()
export class TasksRepository {
  constructor(private readonly prisma: PrismaService) {}

  findWorkspaceBySlug(slug: string) {
    return this.prisma.workspace.findUnique({ where: { slug }, select: { id: true } });
  }

  findProjectByKey(workspaceId: string, key: string) {
    return this.prisma.project.findUnique({
      where: { workspaceId_key: { workspaceId, key } },
      select: { id: true, key: true },
    });
  }

  /** The project-local list, oldest first. `id` is part of the row, not part of ordering. */
  listByProject(projectId: string): Promise<TaskRow[]> {
    return this.prisma.task.findMany({
      where: { projectId },
      include: taskInclude,
      orderBy: { number: 'asc' },
    });
  }

  /** One task of the project by its project-local number, or null (UL-276). */
  findByNumber(projectId: string, number: number): Promise<TaskRow | null> {
    return this.prisma.task.findUnique({
      where: { projectId_number: { projectId, number } },
      include: taskInclude,
    });
  }

  /**
   * The message a task is or was created from (UL-283), with the facts the source block needs.
   * A soft-deleted message has its `bodyText` cleared by the delete itself, so reading the text
   * here never undoes the deletion.
   */
  findMessageForSource(messageId: string) {
    return this.prisma.message.findUnique({
      where: { id: messageId },
      select: {
        id: true,
        channelId: true,
        deletedAt: true,
        bodyText: true,
        author: { select: { id: true, name: true } },
        channel: { select: { workspaceId: true } },
      },
    });
  }

  /**
   * Every task created from any of the given messages, in one query (UL-284): the history page
   * carries up to 100 messages, and a plaque per message must not cost a query per message.
   * `projectId` and `workspaceId` ride along because the access filter needs them per task.
   */
  findBySourceMessages(messageIds: string[]): Promise<
    {
      id: string;
      number: number;
      title: string;
      sourceMessageId: string | null;
      projectId: string;
      project: { key: string; workspaceId: string };
      column: { category: ColumnCategory };
    }[]
  > {
    if (messageIds.length === 0) return Promise.resolve([]);
    return this.prisma.task.findMany({
      where: { sourceMessageId: { in: messageIds } },
      // Without ORDER BY Postgres owes no order, and the plaques of one message would shuffle
      // between reads (UL-284): creation order is what a reader expects them in.
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: {
        id: true,
        number: true,
        title: true,
        sourceMessageId: true,
        projectId: true,
        project: { select: { key: true, workspaceId: true } },
        column: { select: { category: true } },
      },
    });
  }

  /**
   * Creates a task in the TODO column. The membership facts are re-read under row locks, then
   * the project row itself hands out the number (`UPDATE ... RETURNING task_seq`) in the same
   * transaction — concurrent creators serialize on that one row and can neither reuse nor skip a
   * number because a validation or permission failure happens before the increment.
   *
   * Returns `undefined` when the workspace membership is gone (404), `'forbidden'` when the
   * project membership or task write rule no longer holds (403), and the created row otherwise.
   */
  createTask(
    workspaceId: string,
    projectId: string,
    { title, description, sourceMessageId }: CreateTaskRequest,
    userId: string,
    canWrite: (workspaceRole: WsRole | null, projectRole: ProjectRole | null) => boolean,
  ): Promise<TaskRow | undefined | 'forbidden'> {
    return this.prisma.$transaction(async (tx) => {
      const workspaceMembers = await tx.$queryRaw<{ role: WsRole }[]>`
        SELECT role FROM workspace_members
        WHERE workspace_id = ${workspaceId}::uuid AND user_id = ${userId}::uuid
        FOR SHARE
      `;
      if (workspaceMembers.length === 0) return undefined;

      const projectMembers = await tx.$queryRaw<{ role: ProjectRole }[]>`
        SELECT pm.role FROM project_members pm
        JOIN users u ON u.id = pm.user_id
        WHERE pm.project_id = ${projectId}::uuid AND pm.user_id = ${userId}::uuid
          AND u.deactivated_at IS NULL
        FOR UPDATE OF pm FOR SHARE OF u
      `;
      const projectRole = projectMembers[0]?.role ?? null;
      if (!canWrite(workspaceMembers[0]?.role ?? null, projectRole)) return 'forbidden';

      const [project] = await tx.$queryRaw<{ key: string; task_seq: number }[]>`
        UPDATE projects
        SET task_seq = task_seq + 1
        WHERE id = ${projectId}::uuid
        RETURNING key, task_seq
      `;
      if (!project) return undefined;

      // Categories are not unique once custom columns arrive (UL-306): take the oldest TODO
      // column (uuidv7 ids grow with creation time) so every create picks the same one.
      const findTodoColumn = async () => {
        const [column] = await tx.$queryRaw<{ id: string }[]>`
          SELECT id FROM board_columns
          WHERE project_id = ${projectId}::uuid AND category = 'TODO'
          ORDER BY id
          LIMIT 1
        `;
        return column;
      };
      let todo = await findTodoColumn();
      if (!todo) {
        // Columns cannot be removed through this slice, so a missing TODO means the project was
        // written before the invariant existed — e.g. by an API instance that
        // still ran the previous release during a rolling deploy, after the backfill migration. The project row lock
        // makes restoring it here deterministic. Categories are not unique: custom columns of the
        // same category arrive in UL-306, so restore exactly the missing base rows.
        const existing = await tx.boardColumn.findMany({
          where: { projectId },
          select: { category: true },
        });
        const missing = BASE_BOARD_COLUMNS.filter(
          (column) => !existing.some((row) => row.category === column.category),
        );
        if (missing.length > 0) {
          await tx.boardColumn.createMany({
            data: missing.map((column) => ({ projectId, ...column })),
          });
        }
        todo = await findTodoColumn();
      }
      if (!todo) throw new Error(`Project ${projectId} has no TODO board column`);

      return tx.task.create({
        data: {
          projectId,
          number: project.task_seq,
          title,
          description,
          authorId: userId,
          columnId: todo.id,
          ...(sourceMessageId === undefined ? {} : { sourceMessageId }),
        },
        include: taskInclude,
      });
    });
  }
}
