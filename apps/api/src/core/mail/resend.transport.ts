import { MailDeliveryError, type MailMessage, type MailTransport } from './mail.types.js';

const RESEND_EMAILS_URL = 'https://api.resend.com/emails';
const SEND_TIMEOUT_MS = 10_000;

/**
 * Resend over its HTTP API (no SDK: one POST is all we need). The key and the sender come from
 * RESEND_API_KEY and MAIL_FROM. Errors keep only the status and Resend's error `name`; Resend's
 * `message` can quote the recipient, so it is never read.
 */
export class ResendMailTransport implements MailTransport {
  readonly name = 'resend';

  constructor(
    private readonly apiKey: string,
    private readonly from: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async send(message: MailMessage): Promise<void> {
    let response: Response;
    try {
      response = await this.fetchImpl(RESEND_EMAILS_URL, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          'Content-Type': 'application/json',
          ...(message.idempotencyKey ? { 'Idempotency-Key': message.idempotencyKey } : {}),
        },
        body: JSON.stringify({
          from: this.from,
          to: [message.to],
          subject: message.subject,
          text: message.text,
          html: message.html,
        }),
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      });
    } catch (error) {
      const timedOut = error instanceof Error && error.name === 'TimeoutError';
      throw new MailDeliveryError(this.name, timedOut ? 'timeout' : 'network error');
    }
    if (response.ok) return;
    let name = 'unknown';
    try {
      const body = (await response.json()) as { name?: unknown };
      if (typeof body.name === 'string' && /^[a-z_]{1,64}$/.test(body.name)) name = body.name;
    } catch {
      // A body that is not JSON says nothing more than the status.
    }
    throw new MailDeliveryError(this.name, `status ${String(response.status)} ${name}`);
  }
}
