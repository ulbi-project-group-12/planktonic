/**
 * How application services change the room membership of sockets that are already open.
 * Implementations must not fail the request that triggered the membership change: a missed join
 * is healed when the socket reconnects and reads its rooms from the database again.
 */
export abstract class RealtimeRooms {
  abstract joinUsersToChannel(userIds: readonly string[], channelId: string): void;
}
