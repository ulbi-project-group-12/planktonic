import { Injectable } from '@nestjs/common';
import { Prisma } from '../../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import type { SettingOverride } from './settings.resolve.js';

/** `system_settings` (UL-545): the admin's overrides of the registry. */
@Injectable()
export class SettingsRepository {
  constructor(private readonly prisma: PrismaService) {}

  async listOverrides(): Promise<Map<string, SettingOverride>> {
    const rows = await this.prisma.systemSetting.findMany();
    return new Map(
      rows.map((row) => [
        row.key,
        {
          value: row.value,
          version: row.version,
          updatedAt: row.updatedAt,
          updatedBy: row.updatedBy,
        },
      ]),
    );
  }

  /** One transaction for the write, its audit record and any hook (fail-closed). */
  transaction<T>(work: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    return this.prisma.$transaction(work);
  }

  /**
   * Serializes writers of one key for the rest of the transaction, even when no row exists yet,
   * so the `before` an audit record keeps is exactly the value the write replaced.
   */
  async lockKey(tx: Prisma.TransactionClient, key: string): Promise<SettingOverride | null> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`system_settings:${key}`}))`;
    const row = await tx.systemSetting.findUnique({ where: { key } });
    return row
      ? {
          value: row.value,
          version: row.version,
          updatedAt: row.updatedAt,
          updatedBy: row.updatedBy,
        }
      : null;
  }

  async write(
    tx: Prisma.TransactionClient,
    key: string,
    value: unknown,
    updatedBy: string,
  ): Promise<number> {
    // A JSON `null` (an optional setting switched off) is Prisma.JsonNull, not SQL NULL.
    const json = value === null ? Prisma.JsonNull : (value as Prisma.InputJsonValue);
    const row = await tx.systemSetting.upsert({
      where: { key },
      create: { key, value: json, updatedBy },
      update: { value: json, updatedBy, version: { increment: 1 } },
      select: { version: true },
    });
    return row.version;
  }

  async remove(tx: Prisma.TransactionClient, key: string): Promise<void> {
    await tx.systemSetting.deleteMany({ where: { key } });
  }

  /** An audit record of a settings change, for the rollback route. */
  findAuditRecord(id: string) {
    return this.prisma.auditLog.findUnique({
      where: { id },
      select: { action: true, targetType: true, targetId: true, before: true },
    });
  }
}
