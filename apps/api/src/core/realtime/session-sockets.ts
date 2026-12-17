/**
 * Ends the open sockets of a session whose refresh chain was revoked (logout, refresh-token reuse).
 * The client reconnects, and the handshake refuses a revoked session with `auth.unauthorized`
 * (ADR-0006). Never throws into the request that revoked the session.
 */
export abstract class SessionSockets {
  abstract disconnectSession(sessionId: string): void;
  /**
   * Publishes a disconnect reliably and rejects when the relay cannot accept it, so an outbox
   * job retries instead of losing the disconnect across worker restarts.
   */
  disconnectSessionNow?(sessionId: string): Promise<void>;
}
