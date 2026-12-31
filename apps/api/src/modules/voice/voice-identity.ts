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

/**
 * Participant attribute with the generation of a `legacy` token (UL-1098): all sessions of a person
 * share the bare identity, and this tells the worker which of them is connected. LiveKit copies it into
 * the tokens it renews, and a participant cannot change it (`canUpdateOwnMetadata: false`). The others
 * in the room can read it: a small counter, never a session id.
 */
export const VOICE_GENERATION_ATTRIBUTE = 'generation';

export function voiceProtocolVersion(protocol: VoiceAccessProtocol | undefined): 1 | 2 {
  return protocol === 'generation' ? 2 : 1;
}
