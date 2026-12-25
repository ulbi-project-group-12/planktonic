import type { Env } from '../../core/config/env.js';

export type VoiceAccessProtocol = Env['VOICE_ACCESS_PROTOCOL'];

/** Protocol 1 (`legacy`): bare lowercase user UUID identity. */
export function legacyVoiceIdentity(userId: string): string {
  return userId.toLowerCase();
}

/** Protocol 2 (`generation`): `v2:<lowerUserId>:<decimalGeneration>`, stable within one grant. */
export function generationVoiceIdentity(userId: string, generation: bigint): string {
  return `v2:${userId.toLowerCase()}:${generation.toString(10)}`;
}

export function voiceProtocolVersion(protocol: VoiceAccessProtocol | undefined): 1 | 2 {
  return protocol === 'generation' ? 2 : 1;
}
