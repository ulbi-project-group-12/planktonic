import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { apiError } from '../../core/errors/api-error.js';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import type { Prisma, WsRole } from '../../generated/prisma/client.js';
import { lockActorRole } from '../workspace/workspace.repository.js';

const settingsSelect = {
  baseUrl: true,
  chatModel: true,
  apiKeyCiphertext: true,
  apiKeyLast4: true,
  enabled: true,
  dailyTokenBudget: true,
  rpmLimit: true,
  version: true,
  lastCheckError: true,
} satisfies Prisma.WorkspaceAiSettingsSelect;

/** With the sealed key: never an answer of the api as it is. */
export type StoredAiSettings = Prisma.WorkspaceAiSettingsGetPayload<{
  select: typeof settingsSelect;
}>;

export type NewAiSettings = Omit<StoredAiSettings, 'version' | 'lastCheckError'>;

/** Who writes, and the rule for their role, which is read again under the locks. */
export interface AiSettingsWrite {
  workspaceId: string;
  userId: string;
  canUpdate: (role: WsRole) => boolean;
}

@Injectable()
export class WorkspaceAiSettingsRepository {
  constructor(private readonly prisma: PrismaService) {}

  findWorkspace(slug: string) {
    return this.prisma.workspace.findUnique({ where: { slug }, select: { id: true } });
  }

  find(workspaceId: string): Promise<StoredAiSettings | null> {
    return this.prisma.workspaceAiSettings.findUnique({
      where: { workspaceId },
      select: settingsSelect,
    });
  }

  /**
   * Stores what `next` makes of the row as it is under the locks; `next` throws to refuse.
   * `onSaved` writes the audit record in the same transaction.
   */
  save(
    write: AiSettingsWrite,
    next: (stored: StoredAiSettings | null) => NewAiSettings,
    onSaved: (
      tx: Prisma.TransactionClient,
      before: StoredAiSettings | null,
      after: NewAiSettings,
    ) => Promise<unknown>,
  ): Promise<StoredAiSettings> {
    const { workspaceId, userId } = write;
    return this.locked(write, async (tx, stored) => {
      const settings = next(stored);
      const data = {
        ...settings,
        version: randomUUID(),
        updatedById: userId,
        // The last check was of the settings before.
        lastCheckedAt: null,
        lastCheckError: null,
      };
      const saved = await tx.workspaceAiSettings.upsert({
        where: { workspaceId },
        create: { workspaceId, ...data },
        update: data,
        select: settingsSelect,
      });
      await onSaved(tx, stored, settings);
      return saved;
    });
  }

  /**
   * What a call of `at` says about the settings `version` (UL-950): an error code, or null when it
   * went well. Nothing for other settings than these, nor after a later call. `version` stays.
   */
  async noteCheck(
    workspaceId: string,
    version: string,
    at: Date,
    error: string | null,
  ): Promise<void> {
    await this.prisma.workspaceAiSettings.updateMany({
      where: {
        workspaceId,
        version,
        OR: [{ lastCheckedAt: null }, { lastCheckedAt: { lte: at } }],
      },
      data: { lastCheckedAt: at, lastCheckError: error },
    });
  }

  /** Deletes the row, the sealed key with it. Without one nothing is written. */
  remove(
    write: AiSettingsWrite,
    onRemoved: (tx: Prisma.TransactionClient, before: StoredAiSettings) => Promise<unknown>,
  ): Promise<void> {
    return this.locked(write, async (tx, stored) => {
      if (!stored) return;
      await tx.workspaceAiSettings.delete({
        where: { workspaceId: write.workspaceId },
        select: { workspaceId: true },
      });
      await onRemoved(tx, stored);
    });
  }

  /**
   * Runs a write of somebody who still may make it. Lock order: users, workspace_members, then the
   * workspace, as a rename takes them. The lock of the workspace puts the writes of its settings in a
   * line, the first save included, when there is no row to lock yet.
   */
  private locked<T>(
    { workspaceId, userId, canUpdate }: AiSettingsWrite,
    run: (tx: Prisma.TransactionClient, stored: StoredAiSettings | null) => Promise<T>,
  ): Promise<T> {
    return this.prisma.$transaction(async (tx) => {
      const role = await lockActorRole(tx, workspaceId, userId);
      if (!role) throw apiError(404, 'workspace.not_found');
      if (!canUpdate(role)) throw apiError(403, 'workspace.update_forbidden');
      await tx.$queryRaw`
        SELECT 1 FROM workspaces WHERE id = ${workspaceId}::uuid FOR NO KEY UPDATE`;
      const stored = await tx.workspaceAiSettings.findUnique({
        where: { workspaceId },
        select: settingsSelect,
      });
      return run(tx, stored);
    });
  }
}
