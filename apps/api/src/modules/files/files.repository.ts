import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import type { FileStatus } from '../../generated/prisma/client.js';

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
} as const;

/** A file with the message it is attached to: what a download checks (UL-264). */
export interface DownloadTargetRow extends FileRow {
  /** Set by the preview worker (UL-266) once an image's previews exist; null otherwise. */
  width: number | null;
  message: { channelId: string; deletedAt: Date | null } | null;
}

const downloadTargetSelect = {
  ...fileSelect,
  width: true,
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
   * Moves a PENDING file to its final status with the stored size. Conditional on PENDING, so two
   * concurrent `complete` calls settle the row once; the loser reads the winner's result.
   */
  async settle(id: string, status: 'READY' | 'REJECTED', size: number): Promise<FileRow | null> {
    await this.prisma.file.updateMany({
      where: { id, status: 'PENDING' },
      data: { status, size, completedAt: new Date() },
    });
    return this.findById(id);
  }
}
