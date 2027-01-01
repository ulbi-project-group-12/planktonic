import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import type { TwoFactorKeyRing } from '../../core/config/env.js';

// The access keys workspaces store for their own AI provider (UL-537), sealed with AES-256-GCM under
// AI_KEYS_ENCRYPTION_KEYS, in the format of the 2FA secrets: `<version>:<iv>.<tag>.<data>` in base64.
// No message of an error here has a key or a ciphertext in it.

/** What a key was given for. It is authenticated with the key, so a sealed key opens for nothing else. */
export interface ProviderKeyOwner {
  workspaceId: string;
  baseUrl: string;
}

const TAG_BYTES = 16;

function subkey(masterKey: Buffer): Buffer {
  return Buffer.from(hkdfSync('sha256', masterKey, 'ai-keys-v1', 'provider-key-v1', 32));
}

function ownerData({ workspaceId, baseUrl }: ProviderKeyOwner): Buffer {
  return Buffer.from(JSON.stringify([workspaceId, baseUrl]), 'utf8');
}

/** Seals with the first key of the ring. */
export function sealProviderKey(
  apiKey: string,
  owner: ProviderKeyOwner,
  ring: TwoFactorKeyRing,
): string {
  const masterKey = ring.keys.get(ring.currentVersion);
  if (!masterKey) throw new Error('The AI key ring has no current key');
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', subkey(masterKey), iv, {
    authTagLength: TAG_BYTES,
  }).setAAD(ownerData(owner));
  const sealed = Buffer.concat([cipher.update(apiKey, 'utf8'), cipher.final()]);
  const parts = [iv, cipher.getAuthTag(), sealed].map((part) => part.toString('base64'));
  return `${ring.currentVersion}:${parts.join('.')}`;
}

/**
 * The access key, or null when it cannot be opened: no ring, a version the ring does not hold, another
 * key under the same version, another workspace or address, or damaged data. The caller must not fall
 * back to another provider then.
 */
export function openProviderKey(
  ciphertext: string,
  owner: ProviderKeyOwner,
  ring: TwoFactorKeyRing | null,
): string | null {
  const separator = ciphertext.indexOf(':');
  const masterKey = ring?.keys.get(ciphertext.slice(0, Math.max(separator, 0)));
  if (!masterKey) return null;
  const [iv, tag, sealed, ...rest] = ciphertext
    .slice(separator + 1)
    .split('.')
    .map((part) => Buffer.from(part, 'base64'));
  if (iv?.length !== 12 || tag?.length !== TAG_BYTES || !sealed || rest.length > 0) return null;
  try {
    const decipher = createDecipheriv('aes-256-gcm', subkey(masterKey), iv, {
      authTagLength: TAG_BYTES,
    })
      .setAAD(ownerData(owner))
      .setAuthTag(tag);
    return Buffer.concat([decipher.update(sealed), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

/** A shorter key shows nothing, as in the audit journal: four characters would be most of it. */
const MIN_LENGTH_TO_SHOW_TAIL = 12;

export function keyTail(apiKey: string): string | null {
  return apiKey.length < MIN_LENGTH_TO_SHOW_TAIL ? null : apiKey.slice(-4);
}
