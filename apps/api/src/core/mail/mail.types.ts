/** One rendered letter, ready for a transport. */
export interface MailMessage {
  to: string;
  subject: string;
  text: string;
  html: string;
  /**
   * Stable id of this letter for providers that deduplicate retries (Resend's Idempotency-Key).
   * Never a secret: it may show up in the provider's dashboard.
   */
  idempotencyKey?: string;
}

/** Sends letters. Implementations must never log a recipient, a subject or a body. */
export interface MailTransport {
  readonly name: 'resend' | 'smtp' | 'log' | 'disabled';
  send(message: MailMessage): Promise<void>;
}

/** Injection token of the configured transport. */
export const MAIL_TRANSPORT = Symbol('MAIL_TRANSPORT');

/** A failed send, described without any part of the letter. */
export class MailDeliveryError extends Error {
  constructor(
    readonly transport: MailTransport['name'],
    readonly reason: string,
  ) {
    super(`Mail delivery through ${transport} failed: ${reason}`);
    this.name = 'MailDeliveryError';
  }
}
