import { Injectable } from '@nestjs/common';
import { Prisma } from '../../../generated/prisma/client.js';
import { PrismaService } from '../../../core/prisma/prisma.service.js';

export interface PasskeyRow {
  id: string;
  userId: string;
  credentialId: string;
  publicKey: Uint8Array;
  counter: bigint;
  transports: string[];
  backedUp: boolean;
  name: string;
  createdAt: Date;
  lastUsedAt: Date | null;
}

export interface NewPasskey {
  userId: string;
  credentialId: string;
  publicKey: Uint8Array;
  counter: bigint;
  transports: string[];
  backedUp: boolean;
  aaguid: string | null;
  name: string;
}

export type CreatePasskeyResult =
  { kind: 'created'; passkey: PasskeyRow } | { kind: 'limit_reached' } | { kind: 'duplicate' };

const ROW_SELECT = {
  id: true,
  userId: true,
  credentialId: true,
  publicKey: true,
  counter: true,
  transports: true,
  backedUp: true,
  name: true,
  createdAt: true,
  lastUsedAt: true,
} as const;

@Injectable()
export class PasskeyRepository {
  constructor(private readonly prisma: PrismaService) {}

  list(userId: string): Promise<PasskeyRow[]> {
    return this.prisma.passkey.findMany({
      where: { userId },
      orderBy: { createdAt: 'asc' },
      select: ROW_SELECT,
    });
  }

  findByCredentialId(credentialId: string): Promise<PasskeyRow | null> {
    return this.prisma.passkey.findUnique({ where: { credentialId }, select: ROW_SELECT });
  }

  /**
   * Inserts the passkey unless the account already holds `limit` of them. The count and the
   * insert run under a lock on the user row, so two parallel registrations cannot both pass it.
   */
  async create(passkey: NewPasskey, limit: number): Promise<CreatePasskeyResult> {
    try {
      return await this.prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT 1 FROM users WHERE id = ${passkey.userId}::uuid FOR UPDATE`;
        const count = await tx.passkey.count({ where: { userId: passkey.userId } });
        if (count >= limit) return { kind: 'limit_reached' } as const;
        const created = await tx.passkey.create({
          data: { ...passkey, publicKey: Buffer.from(passkey.publicKey) },
          select: ROW_SELECT,
        });
        return { kind: 'created', passkey: created } as const;
      });
    } catch (error) {
      // The credential id is unique: the authenticator already registered this key here.
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        return { kind: 'duplicate' };
      }
      throw error;
    }
  }

  /**
   * Records a sign-in: the new signature counter and when. Bound to the counter the verification
   * read, so of two parallel sign-ins with one counter value (a cloned authenticator, or a replay
   * race) only one is recorded.
   */
  async recordUse(
    id: string,
    verifiedCounter: bigint,
    newCounter: bigint,
    backedUp: boolean,
  ): Promise<boolean> {
    const { count } = await this.prisma.passkey.updateMany({
      where: { id, counter: verifiedCounter },
      data: { counter: newCounter, backedUp, lastUsedAt: new Date() },
    });
    return count === 1;
  }

  async delete(userId: string, id: string): Promise<boolean> {
    const { count } = await this.prisma.passkey.deleteMany({ where: { id, userId } });
    return count === 1;
  }
}
