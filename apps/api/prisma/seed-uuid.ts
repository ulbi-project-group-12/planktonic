import { createHash } from 'node:crypto';

// Name-based UUIDs for the development seeds (UL-425). The same name always gives the same UUID,
// so a re-run of a seed addresses the same rows instead of creating new ones.

/**
 * The project's own namespace for seed UUIDs (a random v4, fixed forever). Real client keys are
 * UUIDv7 with the current time, so v5 keys in this namespace never collide with them.
 */
export const SEED_NS = 'bb84bd56-b4eb-44ad-a6d3-06e2e01a06f9';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * UUIDv5 (RFC 9562 §5.5): SHA-1 of the namespace bytes followed by the UTF-8 name, the first 16
 * bytes kept, then the version (5) and variant (0b10) bits set. Built on `node:crypto` so the api
 * needs no `uuid` dependency for it.
 */
export function uuidv5(name: string, namespace: string = SEED_NS): string {
  if (!UUID_PATTERN.test(namespace)) {
    throw new Error(`uuidv5: namespace "${namespace}" is not a UUID`);
  }
  const bytes = createHash('sha1')
    .update(Buffer.from(namespace.replaceAll('-', ''), 'hex'))
    .update(name, 'utf8')
    .digest()
    .subarray(0, 16);
  bytes.writeUInt8((bytes.readUInt8(6) & 0x0f) | 0x50, 6);
  bytes.writeUInt8((bytes.readUInt8(8) & 0x3f) | 0x80, 8);
  const hex = bytes.toString('hex');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20, 32),
  ].join('-');
}
