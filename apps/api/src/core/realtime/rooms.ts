/**
 * Socket.IO room names (STACK §4.1). Rooms are joined server-side only, in the handshake; a client
 * never names one. Every emitter builds the name here, so producers and the gateway cannot disagree
 * on its form. Room names are case-sensitive while a UUID is not (`z.uuid()` accepts upper case):
 * ids are lower-cased here, the form Postgres prints.
 *
 * There are no channel rooms (ADR-0006): channel events go to the `session:{id}` rooms of the
 * readers' live sessions, read at emit time, so room membership never has to follow access
 * changes or session revocations.
 */

/** Every socket of one user, on any device and replica: personal events (`channel:removed`). */
export function userRoom(userId: string): `user:${string}` {
  return `user:${userId.toLowerCase()}`;
}

/**
 * Every socket opened with one session's tokens: the target of channel events (only while the
 * session is live) and of the disconnect when it is revoked.
 */
export function sessionRoom(sessionId: string): `session:${string}` {
  return `session:${sessionId.toLowerCase()}`;
}
