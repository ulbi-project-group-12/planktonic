import { Logger } from '@nestjs/common';
import type { MailMessage, MailTransport } from './mail.types.js';

/**
 * Development and tests with no mail server configured: one line per letter, without its
 * recipient, subject or body (a sign-in letter's body is a credential). To read letters locally,
 * start Mailpit (`pnpm services:up`) and set SMTP_URL, see docs/mail.md.
 */
export class LogMailTransport implements MailTransport {
  readonly name = 'log';
  private readonly logger = new Logger('Mail');

  send(message: MailMessage): Promise<void> {
    this.logger.log(
      `Mail not sent (MAIL_TRANSPORT=log): ${String(message.text.length)} characters of text; ` +
        'configure SMTP_URL to read it in Mailpit',
    );
    return Promise.resolve();
  }
}

/** MAIL_TRANSPORT=disabled: features that need mail check `MailService.enabled` first. */
export class DisabledMailTransport implements MailTransport {
  readonly name = 'disabled';

  send(): Promise<void> {
    return Promise.reject(new Error('Mail is disabled'));
  }
}
