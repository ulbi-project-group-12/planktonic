import { z } from 'zod';
import { ChannelType } from './channel.js';
import { MessageResponse } from './message.js';

/**
 * Personal saved messages, "Saved" (UL-250). A save is a mark of one user on one message, never
 * state of the channel: nobody else sees it, and it is not announced over the socket to anyone
 * but the user's own tabs (they refetch on focus). The list respects access at read time: a
 * message from a channel the user can no longer read is hidden, and shows up again if access
 * comes back. A deleted message is listed as its tombstone, without text.
 */

/** How many saved messages one page of the list holds at most, and by default. */
export const SAVED_MESSAGES_PAGE_LIMIT = 50;

/**
 * The list cursor: `{savedAt}_{messageId}` of the last item of the previous page. Opaque to the
 * client, which passes back `nextCursor` as it got it.
 */
const SavedCursor = z
  .string()
  .regex(
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    'cursor must be the nextCursor of a previous page',
  )
  // The shape alone lets through a date that does not exist (month 13): that would reach the
  // query as an Invalid Date and fail as a 500, so it is a 400 here.
  .refine((cursor) => !Number.isNaN(Date.parse(cursor.slice(0, cursor.lastIndexOf('_')))), {
    message: 'cursor must be the nextCursor of a previous page',
  });

/** `GET /workspaces/:slug/saved-messages?cursor=&limit=`. Newest saves first. */
export const ListSavedMessagesQuery = z.object({
  cursor: SavedCursor.optional(),
  limit: z
    .string()
    .regex(/^[1-9][0-9]*$/, 'limit must be a positive integer')
    .max(3)
    .transform(Number)
    .pipe(z.number().max(SAVED_MESSAGES_PAGE_LIMIT))
    .default(SAVED_MESSAGES_PAGE_LIMIT),
});

export type ListSavedMessagesQueryInput = z.input<typeof ListSavedMessagesQuery>;
export type ListSavedMessagesQuery = z.output<typeof ListSavedMessagesQuery>;

/** Splits a cursor into its parts; the schema has already checked its form. */
export function parseSavedCursor(cursor: string): { savedAt: Date; messageId: string } {
  const separator = cursor.lastIndexOf('_');
  return {
    savedAt: new Date(cursor.slice(0, separator)),
    messageId: cursor.slice(separator + 1).toLowerCase(),
  };
}

export function savedCursor(savedAt: string, messageId: string): string {
  return `${savedAt}_${messageId}`;
}

/** Where a saved message lives, enough to label it and link to it. */
export const SavedMessageChannel = z.object({
  id: z.uuid(),
  type: ChannelType,
  /** The channel name; `null` for a DM or a group, which the client titles itself. */
  name: z.string().nullable(),
  /** The project key of a channel, `null` for a DM or a group. */
  projectKey: z.string().nullable(),
});

export type SavedMessageChannel = z.infer<typeof SavedMessageChannel>;

export const SavedMessageItem = z.object({
  /** ISO 8601: when the user saved it. */
  savedAt: z.iso.datetime(),
  /** The message as the feed shows it; a deleted one is its tombstone (`body` empty). */
  message: MessageResponse,
  channel: SavedMessageChannel,
});

export type SavedMessageItem = z.infer<typeof SavedMessageItem>;

export const ListSavedMessagesResponse = z.object({
  items: z.array(SavedMessageItem),
  /** Pass back as `cursor` for the next (older) page; `null` on the last page. */
  nextCursor: z.string().nullable(),
});

export type ListSavedMessagesResponse = z.infer<typeof ListSavedMessagesResponse>;

/**
 * `GET /channels/:channelId/saved-messages`: which of the channel's messages the caller has saved,
 * so the open feed can mark them. Every id the user saved there, newest save first.
 */
export const ChannelSavedMessageIdsResponse = z.object({
  messageIds: z.array(z.uuid()),
});

export type ChannelSavedMessageIdsResponse = z.infer<typeof ChannelSavedMessageIdsResponse>;
