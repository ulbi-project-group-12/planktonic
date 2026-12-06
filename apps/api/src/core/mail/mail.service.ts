import { Inject, Injectable, Logger, type OnApplicationShutdown } from '@nestjs/common';
import {
  MAIL_TRANSPORT,
  MailDeliveryError,
  type MailMessage,
  type MailTransport,
} from './mail.types.js';

/**
 * The one way the api sends mail (UL-458; UL-158's confirmation letters reuse it). Callers render
 * a template and hand over the message; this service only sends and logs. Logs name the letter
 * kind and the transport, never the recipient, subject or body.
 */
@Injectable()
export class MailService implements OnApplicationShutdown {
  private readonly logger = new Logger(MailService.name);

  constructor(@Inject(MAIL_TRANSPORT) private readonly transport: MailTransport) {}

  /** False with MAIL_TRANSPORT=disabled: features that need mail answer 503 instead. */
  get enabled(): boolean {
    return this.transport.name !== 'disabled';
  }

  /**
   * True only when a letter really reaches a mailbox (resend, smtp). The `log` transport of
   * development and tests is "enabled" but delivers nothing, so nobody can sign in through it.
   */
  get delivers(): boolean {
    return this.transport.name !== 'disabled' && this.transport.name !== 'log';
  }

  /** Sends one letter. Resolves true when the transport accepted it; never throws. */
  async send(kind: string, message: MailMessage): Promise<boolean> {
    const started = Date.now();
    try {
      await this.transport.send(message);
      this.logger.log(
        `Mail sent kind=${kind} transport=${this.transport.name} ms=${String(Date.now() - started)}`,
      );
      return true;
    } catch (error) {
      const reason = error instanceof MailDeliveryError ? error.reason : 'unexpected error';
      this.logger.warn(
        `Mail failed kind=${kind} transport=${this.transport.name} reason=${reason}`,
      );
      return false;
    }
  }

  onApplicationShutdown(): void {
    const closable = this.transport as Partial<{ close(): void }>;
    closable.close?.();
  }
}
