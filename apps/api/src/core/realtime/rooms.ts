/**
 * Socket.IO room names (STACK §4.1). Rooms are joined server-side only; a client never names one.
 * Every emitter builds the name here, so producers and the gateway cannot disagree on its form.
 * Room names are case-sensitive while a UUID is not (`z.uuid()` accepts upper case): ids are
 * lower-cased here, the form Postgres prints, so a route id and a database id name one room.
 */

/** Every socket of one user, on any device and replica: personal events (mentions, removals). */
export function userRoom(userId: string): `user:${string}` {
  return `user:${userId.toLowerCase()}`;
}

/** Every socket whose user may read the channel. */
export function channelRoom(channelId: string): `channel:${string}` {
  return `channel:${channelId.toLowerCase()}`;
}
