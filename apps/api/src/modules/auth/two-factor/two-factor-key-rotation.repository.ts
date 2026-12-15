import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../../../core/config/env.js';
import { PrismaService } from '../../../core/prisma/prisma.service.js';
import type {
  AppleTokenRow,
  BackupCodeRow,
  RecoveryDraftTokenRow,
  StoredCiphertextVersions,
  TwoFactorReencryptionStore,
  TwoFactorSecretRow,
} from './two-factor-reencryption.js';

@Injectable()
export class TwoFactorKeyRotationRepository implements TwoFactorReencryptionStore {
  constructor(private readonly prisma: PrismaService) {}

  /** Distinct version labels in front of the stored ciphertexts; null for one without a label. */
  async storedCiphertextVersions(): Promise<StoredCiphertextVersions> {
    const [totp, appleTokens, recoveryDraftTokens] = await Promise.all([
      this.prisma.$queryRaw<{ version: string | null }[]>`
        SELECT DISTINCT CASE WHEN strpos(totp_secret_encrypted, ':') > 0
          THEN split_part(totp_secret_encrypted, ':', 1) END AS version
        FROM users WHERE totp_secret_encrypted IS NOT NULL`,
      this.prisma.$queryRaw<{ version: string | null }[]>`
        SELECT DISTINCT CASE WHEN strpos(token_encrypted, ':') > 0
          THEN split_part(token_encrypted, ':', 1) END AS version
        FROM apple_refresh_tokens`,
      this.prisma.$queryRaw<{ version: string | null }[]>`
        SELECT DISTINCT CASE WHEN strpos(draft_token_encrypted, ':') > 0
          THEN split_part(draft_token_encrypted, ':', 1) END AS version
        FROM two_factor_recoveries WHERE draft_token_encrypted IS NOT NULL`,
    ]);
    return {
      totp: totp.map((row) => row.version),
      appleTokens: appleTokens.map((row) => row.version),
      recoveryDraftTokens: recoveryDraftTokens.map((row) => row.version),
    };
  }

  listSecrets(afterId: string | null, take: number): Promise<TwoFactorSecretRow[]> {
    return this.prisma.user.findMany({
      where: { totpSecretEncrypted: { not: null }, ...(afterId ? { id: { gt: afterId } } : {}) },
      select: { id: true, totpSecretEncrypted: true },
      orderBy: { id: 'asc' },
      take,
    });
  }

  /** Compare-and-set: a concurrent disable or restarted setup is reported, never overwritten. */
  async updateSecretIfUnchanged(
    userId: string,
    previousCiphertext: string,
    nextCiphertext: string,
  ): Promise<boolean> {
    // The generation stays: re-encryption is the same setting under another key.
    const updated = await this.prisma.user.updateMany({
      where: { id: userId, totpSecretEncrypted: previousCiphertext },
      data: { totpSecretEncrypted: nextCiphertext },
    });
    return updated.count === 1;
  }

  listUnusedBackupCodes(afterId: string | null, take: number): Promise<BackupCodeRow[]> {
    return this.prisma.twoFactorBackupCode.findMany({
      where: { usedAt: null, ...(afterId ? { id: { gt: afterId } } : {}) },
      select: { id: true, codeHash: true },
      orderBy: { id: 'asc' },
      take,
    });
  }

  listAppleTokens(afterId: string | null, take: number): Promise<AppleTokenRow[]> {
    return this.prisma.appleRefreshToken.findMany({
      where: afterId ? { id: { gt: afterId } } : {},
      select: { id: true, tokenEncrypted: true },
      orderBy: { id: 'asc' },
      take,
    });
  }

  /** Compare-and-set: a token a new Apple sign-in replaced meanwhile is reported, not overwritten. */
  async updateAppleTokenIfUnchanged(
    id: string,
    previousCiphertext: string,
    nextCiphertext: string,
  ): Promise<boolean> {
    const updated = await this.prisma.appleRefreshToken.updateMany({
      where: { id, tokenEncrypted: previousCiphertext },
      data: { tokenEncrypted: nextCiphertext },
    });
    return updated.count === 1;
  }

  listRecoveryDraftTokens(afterId: string | null, take: number): Promise<RecoveryDraftTokenRow[]> {
    return this.prisma.twoFactorRecovery.findMany({
      where: {
        status: 'DRAFT',
        draftTokenEncrypted: { not: null },
        ...(afterId ? { id: { gt: afterId } } : {}),
      },
      select: { id: true, draftTokenEncrypted: true },
      orderBy: { id: 'asc' },
      take,
    });
  }

  /** Compare-and-set: a draft activated, cancelled or superseded meanwhile is reported, not overwritten. */
  async updateRecoveryDraftTokenIfUnchanged(
    id: string,
    previousCiphertext: string,
    nextCiphertext: string,
  ): Promise<boolean> {
    const updated = await this.prisma.twoFactorRecovery.updateMany({
      where: { id, status: 'DRAFT', draftTokenEncrypted: previousCiphertext },
      data: { draftTokenEncrypted: nextCiphertext },
    });
    return updated.count === 1;
  }
}

/**
 * Prisma providers of the standalone command, kept in this repository file because the
 * architecture allows only repositories and core/prisma to touch the Prisma service.
 */
export const twoFactorKeyRotationRepositoryProviders = [
  {
    provide: PrismaService,
    useFactory: (config: ConfigService<Env, true>) => new PrismaService(config),
    inject: [ConfigService],
  },
  {
    provide: TwoFactorKeyRotationRepository,
    useFactory: (prisma: PrismaService) => new TwoFactorKeyRotationRepository(prisma),
    inject: [PrismaService],
  },
];
