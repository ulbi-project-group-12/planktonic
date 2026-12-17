import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import type { FileStatus, Prisma, ProjectRole, WsRole } from '../../generated/prisma/client.js';

/** A file attached to a task, as the task answer lists it (UL-286). */
export interface TaskFileRow {
  fileId: string;
  uploaderId: string;
  name: string;
  size: number;
  mime: string;
  status: FileStatus;
  width: number | null;
  height: number | null;
  createdAt: Date;
}

export type AttachFileResult =
  | { status: 'attached'; file: TaskFileRow }
  | { status: 'already_attached'; file: TaskFileRow }
  | { status: 'task_not_found' }
  | { status: 'file_not_found' }
  | { status: 'attachment_invalid' }
  | { status: 'forbidden' };

export type DetachFileResult = 'detached' | 'task_not_found' | 'attachment_not_found' | 'forbidden';

interface LockedFileRow {
  id: string;
  task_id: string | null;
  uploader_id: string;
  status: string;
  completed: boolean;
}

/**
 * Prisma access for the files of a task (UL-286). The membership facts are re-read under row
 * locks inside every write transaction, as for decisions, so a member removed between the access
 * check and the write cannot attach or detach.
 */
@Injectable()
export class TaskFilesRepository {
  constructor(private readonly prisma: PrismaService) {}

  /** The files attached to the task, in the attach order, with what the card shows of them. */
  async listForTask(taskId: string): Promise<TaskFileRow[]> {
    const rows = await this.prisma.attachment.findMany({
      where: { taskId },
      orderBy: [{ createdAt: 'asc' }, { fileId: 'asc' }],
      select: {
        fileId: true,
        file: {
          select: {
            uploaderId: true,
            name: true,
            size: true,
            mime: true,
            status: true,
            width: true,
            height: true,
            createdAt: true,
          },
        },
      },
    });
    return rows.map(({ fileId, file }) => ({ fileId, ...file }));
  }

  /**
   * Attaches an uploaded file to the task. The file row is locked `FOR UPDATE`, so two attaches
   * racing for one file serialize here; the `attachments` primary key is the last guard. The file
   * must be the caller's own upload made for this very task, settled (`READY`, or a `PENDING`
   * image whose bytes passed the checks, UL-268) and ownerless; a file already attached to this
   * task is a repeated call and answers its state, so a retry never fails.
   */
  attachFile(
    projectId: string,
    number: number,
    fileId: string,
    userId: string,
    canWrite: (workspaceRole: WsRole | null, projectRole: ProjectRole | null) => boolean,
  ): Promise<AttachFileResult> {
    return this.prisma.$transaction(async (tx) => {
      const gate = await lockAndCheckWrite(tx, projectId, userId, canWrite);
      if (gate !== 'ok') return { status: gate };

      const tasks = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM tasks
        WHERE project_id = ${projectId}::uuid AND number = ${number}
        FOR SHARE
      `;
      const task = tasks[0];
      if (task === undefined) return { status: 'task_not_found' };

      const files = await tx.$queryRaw<LockedFileRow[]>`
        SELECT f.id::text AS id, f.task_id::text AS task_id, f.uploader_id::text AS uploader_id,
               f.status, f.completed_at IS NOT NULL AS completed
        FROM files f
        WHERE f.id = ${fileId}::uuid
        FOR UPDATE OF f
      `;
      const file = files[0];
      if (file === undefined) return { status: 'file_not_found' };
      // The attachment state is a statement of its own, after the lock wait: in READ COMMITTED
      // the locking statement keeps the snapshot it took before waiting, so an attachment row
      // committed by the racing attach while this one waited would be invisible in it. A fresh
      // statement sees it, and a repeated attach answers the state instead of hitting the
      // `attachments` primary key with a P2002.
      const attachments = await tx.$queryRaw<{ task_id: string }[]>`
        SELECT a.task_id::text AS task_id FROM attachments a WHERE a.file_id = ${fileId}::uuid
      `;
      const attachmentTaskId = attachments[0]?.task_id ?? null;
      const isAttached = attachments[0] !== undefined;
      if (isAttached && attachmentTaskId?.toLowerCase() === task.id.toLowerCase()) {
        const current = await this.fileRowOf(tx, fileId);
        return { status: 'already_attached', file: current };
      }
      const attachable =
        file.task_id?.toLowerCase() === task.id.toLowerCase() &&
        file.uploader_id.toLowerCase() === userId.toLowerCase() &&
        (file.status === 'READY' || (file.status === 'PENDING' && file.completed)) &&
        !isAttached;
      if (!attachable) return { status: 'attachment_invalid' };

      await tx.attachment.create({ data: { fileId, taskId: task.id } });
      const row = await this.fileRowOf(tx, fileId);
      return { status: 'attached', file: row };
    });
  }

  /**
   * Detaches a file from the task: only the `attachments` row goes. The `files` row and the S3
   * object follow the same fate as a detached channel file (UL-286): nothing removes them today,
   * they wait for the store's cleanup like the orphans of abandoned uploads.
   */
  async detachFile(
    projectId: string,
    number: number,
    fileId: string,
    userId: string,
    canWrite: (workspaceRole: WsRole | null, projectRole: ProjectRole | null) => boolean,
  ): Promise<DetachFileResult> {
    return this.prisma.$transaction(async (tx) => {
      const gate = await lockAndCheckWrite(tx, projectId, userId, canWrite);
      if (gate !== 'ok') return gate;

      const tasks = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM tasks
        WHERE project_id = ${projectId}::uuid AND number = ${number}
        FOR SHARE
      `;
      const task = tasks[0];
      if (task === undefined) return 'task_not_found';

      const { count } = await tx.attachment.deleteMany({
        where: { fileId, taskId: task.id },
      });
      return count === 1 ? 'detached' : 'attachment_not_found';
    });
  }

  private async fileRowOf(tx: Prisma.TransactionClient, fileId: string): Promise<TaskFileRow> {
    const file = await tx.file.findUniqueOrThrow({
      where: { id: fileId },
      select: {
        uploaderId: true,
        name: true,
        size: true,
        mime: true,
        status: true,
        width: true,
        height: true,
        createdAt: true,
      },
    });
    return { fileId, ...file };
  }
}

/**
 * The write gate of every task-file write (UL-286): the caller's workspace and project roles,
 * locked `FOR SHARE` so a removal or a role change serializes with this transaction. Answers
 * 'ok', 'task_not_found' when the caller is not even of the workspace (the project is invisible
 * to them, ADR-0002 §0) or 'forbidden'.
 */
async function lockAndCheckWrite(
  tx: Prisma.TransactionClient,
  projectId: string,
  userId: string,
  canWrite: (workspaceRole: WsRole | null, projectRole: ProjectRole | null) => boolean,
): Promise<'ok' | 'task_not_found' | 'forbidden'> {
  const projects = await tx.$queryRaw<{ workspace_id: string }[]>`
    SELECT workspace_id::text AS workspace_id FROM projects WHERE id = ${projectId}::uuid
  `;
  const workspaceId = projects[0]?.workspace_id;
  if (workspaceId === undefined) return 'task_not_found';

  const workspaceMembers = await tx.$queryRaw<{ role: WsRole }[]>`
    SELECT role FROM workspace_members
    WHERE workspace_id = ${workspaceId}::uuid AND user_id = ${userId}::uuid
    FOR SHARE
  `;
  const workspaceRole = workspaceMembers[0]?.role;
  if (workspaceRole === undefined) return 'task_not_found';

  const projectMembers = await tx.$queryRaw<{ role: ProjectRole }[]>`
    SELECT pm.role FROM project_members pm
    JOIN users u ON u.id = pm.user_id
    WHERE pm.project_id = ${projectId}::uuid AND pm.user_id = ${userId}::uuid
      AND u.deactivated_at IS NULL
    FOR SHARE OF pm, u
  `;
  if (!canWrite(workspaceRole, projectMembers[0]?.role ?? null)) return 'forbidden';
  return 'ok';
}
