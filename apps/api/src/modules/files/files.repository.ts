import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import type { FileStatus, Prisma } from '../../generated/prisma/client.js';

export interface FileRow {
  id: string;
  workspaceId: string;
  /** Exactly one of `channelId` (UL-261) and `taskId` (UL-286): the upload owner. */
  channelId: string | null;
  taskId: string | null;
  uploaderId: string;
  storageKey: string;
  name: string;
  size: number;
  mime: string;
  status: FileStatus;
  createdAt: Date;
  /** Set by `complete`; for an image still PENDING it means "waiting for its previews". */
  completedAt: Date | null;
  /** An image's upright size, set by the preview worker with READY (UL-266); null otherwise. */
  width: number | null;
  height: number | null;
}

const fileSelect = {
  id: true,
  workspaceId: true,
  channelId: true,
  taskId: true,
  uploaderId: true,
  storageKey: true,
  name: true,
  size: true,
  mime: true,
  status: true,
  createdAt: true,
  completedAt: true,
  width: true,
  height: true,
} as const;

/**
 * A file with the owner it is attached to: what a download checks (UL-264, UL-286). Exactly one
 * of `message` and `task` is set for an attached file; both are null for one not attached yet.
 */
export interface DownloadTargetRow extends FileRow {
  message: { channelId: string; deletedAt: Date | null } | null;
  task: { projectId: string } | null;
}

const downloadTargetSelect = {
  ...fileSelect,
  attachment: {
    select: {
      message: { select: { channelId: true, deletedAt: true } },
      task: { select: { projectId: true } },
    },
  },
} as const;

export interface NewFile {
  id: string;
  workspaceId: string;
  /** Exactly one of the two is set: the upload owner (UL-286). */
  channelId: string | null;
  taskId: string | null;
  uploaderId: string;
  storageKey: string;
  name: string;
  size: number;
  mime: string;
}

/**
 * How long a `complete` call holds its claim on a file (UL-261): enough for a server-side copy of
 * at most FILE_MAX_SIZE_BYTES, a HEAD, a ranged read and an update, which the service bounds to
 * well under this. A call whose lease ran out settles nothing; the next call claims the file anew.
 */
export const COMPLETE_LEASE_SECONDS = 60;

/** Prisma access for uploaded files (STACK §3.1). */
@Injectable()
export class FilesRepository {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * A fresh UUIDv7 from Postgres, the same generator as the column default: the storage key
   * contains the file id, so the id must exist before the row.
   */
  async nextId(): Promise<string> {
    const [row] = await this.prisma.$queryRaw<[{ id: string }]>`SELECT uuidv7()::text AS id`;
    return row.id;
  }

  create(file: NewFile): Promise<FileRow> {
    return this.prisma.file.create({ data: file, select: fileSelect });
  }

  findById(id: string): Promise<FileRow | null> {
    return this.prisma.file.findUnique({ where: { id }, select: fileSelect });
  }

  /**
   * The project scope of a task an upload is declared for (UL-286), with the workspace the file
   * row copies. Null when no such task exists.
   */
  async findTaskScope(taskId: string): Promise<{ workspaceId: string; projectId: string } | null> {
    const task = await this.prisma.task.findUnique({
      where: { id: taskId },
      select: { project: { select: { id: true, workspaceId: true } } },
    });
    if (task === null) return null;
    return { workspaceId: task.project.workspaceId, projectId: task.project.id };
  }

  /** The file and the owner that owns it; both owners are null for a file not attached yet. */
  async findDownloadTarget(id: string): Promise<DownloadTargetRow | null> {
    const row = await this.prisma.file.findUnique({ where: { id }, select: downloadTargetSelect });
    if (row === null) return null;
    const { attachment, ...file } = row;
    return { ...file, message: attachment?.message ?? null, task: attachment?.task ?? null };
  }

  /**
   * The same for many files in one query (UL-265): the number of queries does not grow with the
   * number of ids. Missing ids are simply absent from the result.
   */
  async findDownloadTargets(ids: readonly string[]): Promise<DownloadTargetRow[]> {
    const rows = await this.prisma.file.findMany({
      where: { id: { in: [...ids] } },
      select: downloadTargetSelect,
    });
    return rows.map(({ attachment, ...file }) => ({
      ...file,
      message: attachment?.message ?? null,
      task: attachment?.task ?? null,
    }));
  }

  /**
   * Claims a file for one `complete` call (UL-261): sets `completing_until` on a PENDING, never
   * completed file whose lease is free or ran out, by the database clock, so replicas agree.
   * Returns the lease, which fences the settle, or null when the file is settled, completed or
   * claimed by a live call. The claim is one statement: no connection stays held while the call
   * copies and checks the object.
   */
  async claimCompletion(id: string): Promise<Date | null> {
    const rows = await this.prisma.$queryRaw<{ completing_until: Date }[]>`
      UPDATE "files"
      SET "completing_until" = now() + make_interval(secs => ${COMPLETE_LEASE_SECONDS}::double precision)
      WHERE "id" = ${id}::uuid
        AND "status" = 'PENDING'
        AND "completed_at" IS NULL
        AND ("completing_until" IS NULL OR "completing_until" < now())
      RETURNING "completing_until"`;
    return rows[0]?.completing_until ?? null;
  }

  /**
   * Gives up a claim without settling (a `complete` that failed before it could): the next call
   * need not wait for the lease to run out. Only the call's own lease is cleared.
   */
  async releaseCompletion(id: string, lease: Date): Promise<void> {
    await this.prisma.file.updateMany({
      where: { id, completingUntil: lease },
      data: { completingUntil: null },
    });
  }

  /**
   * Moves a claimed PENDING file to its final status with the stored size and, when READY, the
   * type the server detected (UL-262) and the key of the checked copy (`storageKey`), and clears
   * the claim. Fenced by `lease`: it applies only while the lease is still this call's own and has
   * not run out, by the database clock, so the served key is only ever the copy that this lease
   * checked. Returns whether it applied.
   */
  async settle(
    id: string,
    lease: Date,
    status: 'READY' | 'REJECTED',
    size: number,
    mime?: string,
    storageKey?: string,
  ): Promise<boolean> {
    const rows = await this.prisma.$queryRaw<{ id: string }[]>`
      UPDATE "files"
      SET "status" = ${status}::"file_status", "size" = ${size}::integer,
        "mime" = COALESCE(${mime ?? null}::text, "mime"),
        "storage_key" = COALESCE(${storageKey ?? null}::text, "storage_key"),
        "completed_at" = now(), "completing_until" = NULL
      WHERE "id" = ${id}::uuid
        AND "status" = 'PENDING'
        AND "completing_until" = ${lease}::timestamptz
        AND "completing_until" >= now()
      RETURNING "id"`;
    return rows.length === 1;
  }

  /**
   * `complete` of an image (UL-266): records the stored size, the detected type, the key of the
   * checked copy and the completion time, keeps the file PENDING, clears the claim and runs `afterUpdate` (the outbox event for
   * the worker) in the same transaction. Fenced by `lease` like `settle`. Returns whether it
   * applied.
   */
  async completeImage(
    id: string,
    lease: Date,
    storageKey: string,
    size: number,
    mime: string,
    afterUpdate: (tx: Prisma.TransactionClient) => Promise<unknown>,
  ): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<{ id: string }[]>`
        UPDATE "files"
        SET "size" = ${size}::integer, "mime" = ${mime}::text, "storage_key" = ${storageKey}::text,
          "completed_at" = now(), "completing_until" = NULL
        WHERE "id" = ${id}::uuid
          AND "status" = 'PENDING'
          AND "completed_at" IS NULL
          AND "completing_until" = ${lease}::timestamptz
          AND "completing_until" >= now()
        RETURNING "id"`;
      if (rows.length !== 1) return false;
      await afterUpdate(tx);
      return true;
    });
  }

  /**
   * The worker's result for an image (UL-266): READY with its displayed size. Conditional on a
   * completed PENDING row, so a repeated job leaves a READY (or REJECTED) file as it is. Returns
   * whether the row changed.
   */
  async markImageReady(id: string, width: number, height: number): Promise<boolean> {
    const { count } = await this.prisma.file.updateMany({
      where: { id, status: 'PENDING', completedAt: { not: null } },
      data: { status: 'READY', width, height },
    });
    return count === 1;
  }

  /**
   * The live message a file is attached to (UL-268), or null: not attached yet, attached to a
   * task, or its message deleted. The worker announces a ready image to that message's channel.
   */
  async findLiveMessageOf(
    fileId: string,
  ): Promise<{ messageId: string; channelId: string } | null> {
    const attachment = await this.prisma.attachment.findUnique({
      where: { fileId },
      select: { message: { select: { id: true, channelId: true, deletedAt: true } } },
    });
    const message = attachment?.message;
    if (message?.deletedAt !== null) return null;
    return { messageId: message.id, channelId: message.channelId };
  }

  /**
   * The orphans a sweep reaps (UL-766), oldest first: rows no `Attachment` points to, older than
   * `olderThan`, any status. A file that young may still sit in an open composer or wait for its
   * previews; an older one can never become visible again once detached or never attached.
   */
  async findOrphaned(olderThan: Date, limit: number): Promise<FileRow[]> {
    return this.prisma.file.findMany({
      where: { createdAt: { lt: olderThan }, attachment: null },
      orderBy: { createdAt: 'asc' },
      take: limit,
      select: fileSelect,
    });
  }

  /**
   * Deletes the row of an orphan (UL-766) and returns the storage key and mime of the row it
   * deleted, read under the lock (a `complete` that settled since `findOrphaned` wrote a new key),
   * or null when the file is attached, younger, or already gone. Its objects must go with it.
   *
   * The file row is locked first, `FOR UPDATE` like every attach path locks it, and the attachment
   * is checked by a statement of its own after the lock wait. One guarded DELETE would not do: in
   * READ COMMITTED it keeps the snapshot it took before waiting, and an attach only locks the file
   * row without changing it, so Postgres would not re-check the condition and the cascade would
   * remove the attachment just committed. Here a racing attach either commits first (the fresh
   * statement sees its attachment: false) or waits and then finds no file row.
   */
  async deleteIfOrphaned(
    id: string,
    olderThan: Date,
  ): Promise<{ storageKey: string; mime: string } | null> {
    return this.prisma.$transaction(async (tx) => {
      const [locked] = await tx.$queryRaw<{ storage_key: string; mime: string }[]>`
        SELECT storage_key, mime FROM files
        WHERE id = ${id}::uuid AND created_at < ${olderThan}
        FOR UPDATE
      `;
      if (locked === undefined) return null;
      const attachments = await tx.$queryRaw<{ file_id: string }[]>`
        SELECT file_id::text AS file_id FROM attachments WHERE file_id = ${id}::uuid
      `;
      if (attachments.length > 0) return null;
      const { count } = await tx.file.deleteMany({ where: { id } });
      return count > 0 ? { storageKey: locked.storage_key, mime: locked.mime } : null;
    });
  }

  /** An image the worker cannot decode, or one with too many pixels (UL-266). */
  async rejectImage(id: string): Promise<boolean> {
    const { count } = await this.prisma.file.updateMany({
      where: { id, status: 'PENDING', completedAt: { not: null } },
      data: { status: 'REJECTED' },
    });
    return count === 1;
  }
}
