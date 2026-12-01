/**
 * How application services change the room membership of sockets that are already open, on every
 * replica (the cluster adapter forwards `socketsJoin`/`socketsLeave`). Call these after the change
 * commits. Implementations must not fail the request that triggered the membership change: a
 * missed join or leave is healed when the socket reconnects and reads its rooms from the database
 * again.
 */
export abstract class RealtimeRooms {
  /** Puts every open socket of these users into the channel's room. */
  abstract joinUsersToChannel(userIds: readonly string[], channelId: string): void;
  /** Takes every open socket of this user out of these channels' rooms. */
  abstract leaveUserFromChannels(userId: string, channelIds: readonly string[]): void;
}
