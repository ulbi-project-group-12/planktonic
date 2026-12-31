import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import { VoiceRevocationRepository, type VoiceAccessFacts } from './voice-revocation.repository.js';

@Injectable()
export class VoiceRepository {
  constructor(
    private readonly prisma: PrismaService,
    private readonly voiceStates: VoiceRevocationRepository,
  ) {}

  /**
   * Runs `check` and then `sign` inside one transaction that serializes token signing with access
   * removal, re-adding and bare revocation (UL-767, ADR-0010 §4). Lock order: channel →
   * `workspace_members` / active `users` → `project_members` → `channel_members`, all `FOR SHARE`,
   * then `voice_access_states` for writing. A removal either waits until after signing (and then
   * revokes the signed token) or commits first (and the memberships read here deny signing).
   *
   * `check` throws for a caller who gets no token, BEFORE the voice state is locked. The worker may
   * hold that state while it waits for LiveKit, and a refused caller queueing behind it would keep
   * the channel row locked and stop everyone from sending there.
   *
   * Returns `null` when no channel of that id exists under `slug`.
   */
  async withTokenAccess<T>(
    slug: string,
    channelId: string,
    userId: string,
    check: (facts: VoiceAccessFacts) => void,
    sign: (facts: VoiceAccessFacts, generation: bigint) => Promise<T>,
  ): Promise<T | null> {
    return this.prisma.$transaction(async (tx) => {
      const facts = await this.voiceStates.lockAccessFactsForSigning(tx, slug, channelId, userId);
      if (facts === null) return null;
      check(facts);
      const generation = await this.voiceStates.lockStateForSigning(tx, facts.channel.id, userId);
      return sign(facts, generation);
    });
  }
}
