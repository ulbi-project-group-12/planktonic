import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../../core/prisma/prisma.service.js';
import { ExternalAccountRepository } from '../github/github.repository.js';

export const APPLE_PROVIDER = 'apple';

export interface StoredAppleToken {
  id: string;
  clientId: string;
  tokenEncrypted: string;
}

/** Apple's links (UL-522) on the shared external-account rules, plus the stored refresh tokens. */
@Injectable()
export class AppleAccountRepository extends ExternalAccountRepository {
  constructor(prisma: PrismaService) {
    super(prisma, APPLE_PROVIDER);
  }

  /** Keeps the newest token of an authorization; a repeated sign-in replaces the older one. */
  async saveRefreshToken(input: {
    userId: string;
    providerAccountId: string;
    clientId: string;
    tokenEncrypted: string;
  }): Promise<void> {
    const { userId, providerAccountId, clientId, tokenEncrypted } = input;
    await this.prisma.appleRefreshToken.upsert({
      where: { userId_providerAccountId_clientId: { userId, providerAccountId, clientId } },
      create: { userId, providerAccountId, clientId, tokenEncrypted },
      update: { tokenEncrypted },
    });
  }

  findRefreshTokens(userId: string): Promise<StoredAppleToken[]> {
    return this.prisma.appleRefreshToken.findMany({
      where: { userId },
      select: { id: true, clientId: true, tokenEncrypted: true },
      orderBy: { createdAt: 'asc' },
    });
  }

  /** True when the user has an Apple link. */
  async hasLink(userId: string): Promise<boolean> {
    return (
      (await this.prisma.externalAccount.count({ where: { userId, provider: this.provider } })) > 0
    );
  }

  async deleteRefreshToken(id: string): Promise<void> {
    await this.prisma.appleRefreshToken.deleteMany({ where: { id } });
  }
}
