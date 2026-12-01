/**
 * How application services change the room membership of sockets that are already open, on every
 * replica (the cluster adapter forwards the change). Call these after the change commits. Each
 * resolves once the change is published to the other replicas and applied locally, so a caller can
 * re-check access after it. They never reject: a failed change is logged where it can be seen
 * (the adapter itself swallows a failed publish) and is healed when the socket reconnects and reads
 * its rooms from the database again.
 */
export abstract class RealtimeRooms {
  /** Puts every open socket of these users into the channel's room. */
  abstract joinUsersToChannel(userIds: readonly string[], channelId: string): Promise<void>;
  /** Takes every open socket of this user out of these channels' rooms. */
  abstract leaveUserFromChannels(userId: string, channelIds: readonly string[]): Promise<void>;
  /**
   * Disconnects every open socket of this user, so the client reconnects and reads its rooms from
   * the database again. The fail-safe when the rooms to leave cannot be worked out.
   */
  abstract disconnectUser(userId: string): Promise<void>;
}
