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

/** `w.` marks the cursor for the log filter: it can hold a workspace's name. */
export function encodeCursor(position: CursorPosition): string {
  return `w.${Buffer.from(JSON.stringify(position)).toString('base64url')}`;
}

/** The position in a cursor of this `sort`, or null for any other string. */
export function decodeCursor(cursor: string, sort: Sort): CursorPosition | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cursor.slice(2), 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  const position = PositionSchema.safeParse(parsed);
  return position.success && position.data.sort === sort ? position.data : null;
}
