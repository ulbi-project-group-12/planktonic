import { createTransport, type Transporter } from 'nodemailer';
import { MailDeliveryError, type MailMessage, type MailTransport } from './mail.types.js';

const SMTP_TIMEOUT_MS = 10_000;

/** Any SMTP server from SMTP_URL: Mailpit in local development (compose.yaml). */
export class SmtpMailTransport implements MailTransport {
  readonly name = 'smtp';
  private readonly transporter: Transporter;

  constructor(
    url: string,
    private readonly from: string,
  ) {
    this.transporter = createTransport({
      url,
      connectionTimeout: SMTP_TIMEOUT_MS,
      greetingTimeout: SMTP_TIMEOUT_MS,
      socketTimeout: SMTP_TIMEOUT_MS,
      // nodemailer's own logger prints envelopes; ours must not.
      logger: false,
      debug: false,
    });
  }

  async send(message: MailMessage): Promise<void> {
    try {
      await this.transporter.sendMail({
        from: this.from,
        to: message.to,
        subject: message.subject,
        text: message.text,
        html: message.html,
        ...(message.idempotencyKey ? { messageId: `<${message.idempotencyKey}@mail.local>` } : {}),
      });
    } catch (error) {
      const code =
        error instanceof Error && 'code' in error && typeof error.code === 'string'
          ? error.code
          : 'error';
      throw new MailDeliveryError(this.name, code);
    }
  }

  close(): void {
    this.transporter.close();
  }
}
