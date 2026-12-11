import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import type { FileStatus, Prisma } from '../../generated/prisma/client.js';

export interface FileRow {
  id: string;
  workspaceId: string;
  channelId: string;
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

/** A file with the message it is attached to: what a download checks (UL-264). */
export interface DownloadTargetRow extends FileRow {
  message: { channelId: string; deletedAt: Date | null } | null;
}

const downloadTargetSelect = {
  ...fileSelect,
  attachment: { select: { message: { select: { channelId: true, deletedAt: true } } } },
} as const;

export interface NewFile {
  id: string;
  workspaceId: string;
  channelId: string;
  uploaderId: string;
  storageKey: string;
  name: string;
  size: number;
  mime: string;
}

/** Prisma access for uploaded files (STACK §3.1). */
/**
 * How long one `complete` may hold its file's lock (UL-261): a server-side copy of at most
 * FILE_MAX_SIZE_BYTES, a HEAD, a ranged read and an update. A slower call fails and can be retried.
 */
export const COMPLETE_LOCK_TIMEOUT_MS = 30_000;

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

  /** The file and the message that owns it; `message` is null for a file not attached to one. */
  async findDownloadTarget(id: string): Promise<DownloadTargetRow | null> {
    const row = await this.prisma.file.findUnique({ where: { id }, select: downloadTargetSelect });
    if (row === null) return null;
    const { attachment, ...file } = row;
    return { ...file, message: attachment?.message ?? null };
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
    }));
  }

  /**
   * Runs `work` while holding a transaction-scoped advisory lock on the file id, so the
   * `complete` calls of one file run one at a time (UL-261): copy, checks and settle of the
   * second start only after the first has settled the row or failed. `work` uses its own queries;
   * the transaction only holds the lock, for at most `COMPLETE_LOCK_TIMEOUT_MS`.
   */
  async whileCompleting<T>(id: string, work: () => Promise<T>): Promise<T> {
    return this.prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`file_complete:${id}`}))`;
        return work();
      },
      { maxWait: COMPLETE_LOCK_TIMEOUT_MS, timeout: COMPLETE_LOCK_TIMEOUT_MS },
    );
  }

  /**
   * Moves a PENDING file to its final status with the stored size and, when READY, the type the
   * server detected (UL-262). Conditional on PENDING, so two
   * concurrent `complete` calls settle the row once; the loser reads the winner's result.
   */
  async settle(
    id: string,
    status: 'READY' | 'REJECTED',
    size: number,
    mime?: string,
  ): Promise<FileRow | null> {
    await this.prisma.file.updateMany({
      where: { id, status: 'PENDING' },
      data: { status, size, completedAt: new Date(), ...(mime === undefined ? {} : { mime }) },
    });
    return this.findById(id);
  }

  /**
   * `complete` of an image (UL-266): records the stored size, the detected type and the completion
   * time, keeps the file PENDING, and runs `afterUpdate` (the outbox event for the worker) in the
   * same transaction. Conditional on a PENDING row that was never completed, so two concurrent
   * `complete` calls write one event; the loser reads the winner's row.
   */
  async completeImage(
    id: string,
    size: number,
    mime: string,
    afterUpdate: (tx: Prisma.TransactionClient) => Promise<unknown>,
  ): Promise<FileRow | null> {
    await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.file.updateMany({
        where: { id, status: 'PENDING', completedAt: null },
        data: { size, mime, completedAt: new Date() },
      });
      if (count === 1) await afterUpdate(tx);
    });
    return this.findById(id);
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

  /** An image the worker cannot decode, or one with too many pixels (UL-266). */
  async rejectImage(id: string): Promise<boolean> {
    const { count } = await this.prisma.file.updateMany({
      where: { id, status: 'PENDING', completedAt: { not: null } },
      data: { status: 'REJECTED' },
    });
    return count === 1;
  }
}
