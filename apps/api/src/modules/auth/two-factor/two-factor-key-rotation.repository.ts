import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../../../core/config/env.js';
import { PrismaService } from '../../../core/prisma/prisma.service.js';
import type {
  AppleTokenRow,
  TwoFactorReencryptionStore,
  TwoFactorSecretRow,
} from './two-factor-reencryption.js';

@Injectable()
export class TwoFactorKeyRotationRepository implements TwoFactorReencryptionStore {
  constructor(private readonly prisma: PrismaService) {}

  listSecrets(): Promise<TwoFactorSecretRow[]> {
    return this.prisma.user.findMany({
      where: { totpSecretEncrypted: { not: null } },
      select: { id: true, totpSecretEncrypted: true },
    });
  }

  /** Compare-and-set: a concurrent disable or restarted setup is reported, never overwritten. */
  async updateSecretIfUnchanged(
    userId: string,
    previousCiphertext: string,
    nextCiphertext: string,
  ): Promise<boolean> {
    const updated = await this.prisma.user.updateMany({
      where: { id: userId, totpSecretEncrypted: previousCiphertext },
      data: { totpSecretEncrypted: nextCiphertext },
    });
    return updated.count === 1;
  }

  async listUnusedBackupCodeHashes(): Promise<string[]> {
    const rows = await this.prisma.twoFactorBackupCode.findMany({
      where: { usedAt: null },
      select: { codeHash: true },
    });
    return rows.map((row) => row.codeHash);
  }

  listAppleTokens(): Promise<AppleTokenRow[]> {
    return this.prisma.appleRefreshToken.findMany({ select: { id: true, tokenEncrypted: true } });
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
