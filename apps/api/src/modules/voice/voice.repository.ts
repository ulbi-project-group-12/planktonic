import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import { VoiceRevocationRepository, type LockedVoiceFacts } from './voice-revocation.repository.js';

export type VoiceTokenLockedFacts = LockedVoiceFacts;

@Injectable()
export class VoiceRepository {
  constructor(
    private readonly prisma: PrismaService,
    private readonly voiceStates: VoiceRevocationRepository,
  ) {}

  /**
   * Runs `sign` inside a transaction holding the locks that serialize token signing with access
   * removal and bare revocation (UL-767, ADR-0010). Lock order: channel (`FOR SHARE`) →
   * `workspace_members` / active `users` (`FOR SHARE`) → `project_members` (`FOR SHARE`) →
   * `channel_members` (`FOR SHARE`) → `voice_access_states` (`FOR SHARE`), shared with the worker's
   * bare-removal lock method (`lockVoiceFactsInTx`). Removals take channel or membership `FOR
   * UPDATE` before locking voice states `FOR UPDATE`, so a removal either waits until after
   * signing (and then revokes the signed token) or commits first (and the membership re-read here
   * denies signing). Returns `null` when no channel of that id exists under `slug`.
   */
  async withTokenAccess<T>(
    slug: string,
    channelId: string,
    userId: string,
    sign: (facts: VoiceTokenLockedFacts) => Promise<T>,
  ): Promise<T | null> {
    return this.prisma.$transaction(async (tx) => {
      const facts = await this.voiceStates.lockVoiceFactsInTx(tx, channelId, userId, {
        stateMode: 'SHARE',
        slug,
      });
      if (facts === null) return null;
      return sign(facts);
    });
  }
}
