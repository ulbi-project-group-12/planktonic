import { Injectable, Logger } from '@nestjs/common';
import type { Locale } from '@app/contracts';
import { z } from 'zod';
import { MailService } from '../../core/mail/mail.service.js';
import { letterLocale } from '../../core/mail/mail-locale.js';
import {
  accountBlockedLetter,
  accountUnblockedLetter,
} from '../../core/mail/templates/account-status.js';
import type { OutboxPayload } from '../../core/outbox/outbox-events.js';
import { settingsProductName } from '../../core/settings/settings.product-name.js';
import { SettingsService } from '../../core/settings/settings.service.js';
import { AccountLetterRepository } from './account-letter.repository.js';

const ClosedSchema = z.object({ deactivatedAt: z.string() });

/** Writes to a user about a ban or an unban (UL-565), in the worker. Logs hold ids only. */
@Injectable()
export class AccountLetterService {
  private readonly logger = new Logger(AccountLetterService.name);

  constructor(
    private readonly repository: AccountLetterRepository,
    private readonly mail: MailService,
    private readonly settings: SettingsService,
  ) {}

  /**
   * Throws when the letter was not accepted, so the job runs again. Nothing is sent, and the job is
   * done, when mail is off or when the letter is no longer true: a ban letter only goes out while
   * that very ban holds, an unban letter only while the account is open. The change after it has a
   * letter of its own.
   */
  async deliver({ userId, auditId }: OutboxPayload<'user.account_letter'>): Promise<void> {
    if (!this.mail.enabled) {
      this.logger.log(`Account letter not sent, mail is off audit=${auditId}`);
      return;
    }
    const [user, change] = await Promise.all([
      this.repository.findUser(userId),
      this.repository.findChange(auditId, userId),
    ]);
    if (!user || !change) {
      this.logger.warn(`Account letter not sent, nothing to write about audit=${auditId}`);
      return;
    }

    const blocked = change.action === 'admin.user.ban';
    const current = blocked
      ? ClosedSchema.safeParse(change.after).data?.deactivatedAt ===
        user.deactivatedAt?.toISOString()
      : user.deactivatedAt === null;
    if (!current) {
      this.logger.log(`Account letter not sent, the account changed since audit=${auditId}`);
      return;
    }

    const kind = blocked ? 'account-blocked' : 'account-unblocked';
    // users_locale_check constrains the column, so the string is a Locale.
    const locale = letterLocale(user.locale as Locale | null, undefined);
    const productName = await settingsProductName(this.settings);
    const letter = blocked
      ? accountBlockedLetter(locale, { productName, reason: change.reason ?? '' })
      : accountUnblockedLetter(locale, { productName });
    const sent = await this.mail.send(kind, {
      to: user.email,
      ...letter,
      // The same on every attempt: the provider drops a letter it already accepted.
      idempotencyKey: `${kind}/${auditId}`,
    });
    if (!sent) throw new Error(`Account letter was not accepted audit=${auditId}`);
  }
}
