import type { MailLocale } from '../mail-locale.js';
import { twoFactorRecoveryEn } from '../messages/en/two-factor-recovery.js';
import { twoFactorRecoveryRu } from '../messages/ru/two-factor-recovery.js';
import type {
  TwoFactorRecoveryCopy,
  TwoFactorRecoveryStage,
} from '../messages/two-factor-recovery.copy.js';
import { escapeHtml, layout } from './html.js';

export interface TwoFactorRecoveryLetter {
  stage: TwoFactorRecoveryStage;
  /** The completion moment, formatted for the letter (UTC, e.g. "2026-12-15 14:32 UTC"). */
  executeAt: string;
  /** The cancel link of the started letter, or the sign-in address of the completion letter. */
  actionUrl: string;
  /** The logo lockup of the header, served from the web origin. */
  logoUrl: string;
  /** The product's display name. */
  productName: string;
}

const copyFor = (product: string): Record<MailLocale, TwoFactorRecoveryCopy> => ({
  en: twoFactorRecoveryEn(product),
  ru: twoFactorRecoveryRu(product),
});

/**
 * The recovery letters of UL-486 in `locale`: the first warns that 2FA will be disabled after
 * the delay and carries the cancellation link; the second reports completion. Only the
 * cancellation link is secret-bearing, and only in the started letter.
 */
export function twoFactorRecoveryLetter(
  locale: MailLocale,
  { stage, executeAt, actionUrl, logoUrl, productName }: TwoFactorRecoveryLetter,
): { subject: string; text: string; html: string } {
  const copy = copyFor(productName)[locale];
  const subject = copy.subject[stage];
  const action = stage === 'started' ? copy.cancelButton : copy.signInButton;
  const warning = stage === 'started' ? copy.cancelWarning : null;
  const text = [
    copy.intro[stage],
    '',
    copy.when(executeAt),
    ...(warning ? ['', warning] : []),
    '',
    `${action}:`,
    actionUrl,
  ].join('\n');
  const safeUrl = escapeHtml(actionUrl);
  const paragraphs = [
    `<p style="margin:0 0 24px;font-size:15px;line-height:22px">${escapeHtml(copy.intro[stage])}</p>`,
    `<p style="margin:0 0 24px;font-size:14px;line-height:20px;color:#4b5563">${escapeHtml(copy.when(executeAt))}</p>`,
    ...(warning
      ? [`<p style="margin:0 0 24px;font-size:15px;line-height:22px">${escapeHtml(warning)}</p>`]
      : []),
    `<p style="margin:0 0 24px"><a href="${safeUrl}" style="display:inline-block;padding:12px 20px;border-radius:8px;background:#4f46e5;color:#ffffff;font-weight:700;text-decoration:none">${escapeHtml(action)}</a></p>`,
  ];
  const html = layout({
    lang: locale,
    title: subject,
    logo: { url: logoUrl, alt: productName },
    paragraphs,
    footer: `${escapeHtml(copy.manual)}<br><span style="word-break:break-all">${safeUrl}</span>`,
  });
  return { subject, text, html };
}
