import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import type { AdminWorkspacesQuery } from '@app/contracts';
import { z } from 'zod';

/**
 * The cursor of the admin workspaces list: where the last row shown stood when it was shown. The
 * next page starts after that place, whatever has happened to the row since.
 */
type Sort = AdminWorkspacesQuery['sort'];

const id = z.uuid();

const PositionSchema = z.discriminatedUnion('sort', [
  z.object({ sort: z.literal('newest'), id }),
  z.object({
    sort: z.literal('name'),
    // `lower(name)` as Postgres made it. A null character would fail the query.
    value: z.string().refine((value) => !value.includes('\u0000')),
    id,
  }),
  z.object({ sort: z.literal('members'), value: z.int32().min(0), id }),
  // Bytes, as text: the total of many files does not fit a JS number.
  z.object({ sort: z.literal('storage'), value: z.string().regex(/^\d{1,30}$/), id }),
]);

export type CursorPosition = z.infer<typeof PositionSchema>;

/*
 * The cursor travels in a query string, which proxies and older api replicas log as it is, and it
 * can hold a workspace's name. So it is sealed with AES-256-GCM under a key derived from
 * JWT_ACCESS_SECRET: it reads as noise everywhere but here. Rotating the secret only makes an open
 * list start over.
 */
const IV_BYTES = 12;
const TAG_BYTES = 16;
/** The plain text is padded to a multiple of this, so its length says little about a name. */
const BLOCK_BYTES = 128;

function key(secret: string): Buffer {
  return Buffer.from(hkdfSync('sha256', secret, '', 'admin-workspaces-cursor-v1', 32));
}

export function encodeCursor(position: CursorPosition, secret: string): string {
  const json = Buffer.from(JSON.stringify(position));
  // JSON.parse ignores the trailing spaces.
  const plain = Buffer.alloc(Math.ceil(json.length / BLOCK_BYTES) * BLOCK_BYTES, ' ');
  json.copy(plain);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key(secret), iv);
  const sealed = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), sealed]).toString('base64url');
}

function open(cursor: string, secret: string): unknown {
  const bytes = Buffer.from(cursor, 'base64url');
  const decipher = createDecipheriv('aes-256-gcm', key(secret), bytes.subarray(0, IV_BYTES), {
    authTagLength: TAG_BYTES,
  });
  decipher.setAuthTag(bytes.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
  const sealed = bytes.subarray(IV_BYTES + TAG_BYTES);
  return JSON.parse(Buffer.concat([decipher.update(sealed), decipher.final()]).toString('utf8'));
}

/** The position in a cursor of this `sort`, or null for any other string. */
export function decodeCursor(cursor: string, sort: Sort, secret: string): CursorPosition | null {
  let parsed: unknown;
  try {
    parsed = open(cursor, secret);
  } catch {
    return null;
  }
  const position = PositionSchema.safeParse(parsed);
  return position.success && position.data.sort === sort ? position.data : null;
}
