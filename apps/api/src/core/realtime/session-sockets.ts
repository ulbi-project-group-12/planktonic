/**
 * Ends the open sockets of a session whose refresh chain was revoked (logout, refresh-token reuse).
 * The client reconnects, and the handshake refuses a revoked session with `auth.unauthorized`
 * (ADR-0006). Never throws into the request that revoked the session.
 */
export abstract class SessionSockets {
  abstract disconnectSession(sessionId: string): void;
}
