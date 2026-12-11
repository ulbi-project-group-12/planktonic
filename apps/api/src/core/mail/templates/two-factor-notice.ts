import type { MailLocale } from '../mail-locale.js';
import { twoFactorNoticeEn } from '../messages/en/two-factor-notice.js';
import { twoFactorNoticeRu } from '../messages/ru/two-factor-notice.js';
import type {
  TwoFactorNoticeCopy,
  TwoFactorNoticeEvent,
} from '../messages/two-factor-notice.copy.js';
import { escapeHtml, layout } from './html.js';

export interface TwoFactorNoticeLetter {
  event: TwoFactorNoticeEvent;
  /** The time of the change, formatted for the letter (UTC, e.g. "2026-12-10 14:32 UTC"). */
  when: string;
  /** Browser and OS of the session that made the change, joined; null when nothing is known. */
  device: string | null;
  /** The security settings page the recipient opens when the change was not theirs. */
  securityUrl: string;
  /** The logo lockup of the header, served from the web origin. */
  logoUrl: string;
  /** The product's display name; the api reads it from PRODUCT_NAME (see product-name.ts). */
  productName: string;
}

const copyFor = (product: string): Record<MailLocale, TwoFactorNoticeCopy> => ({
  en: twoFactorNoticeEn(product),
  ru: twoFactorNoticeRu(product),
});

/**
 * The "your second factor changed" notice of UL-485 in `locale`: what happened, when and from
 * which device, and what to do when it was not the recipient. Carries no secrets or codes.
 */
export function twoFactorNoticeLetter(
  locale: MailLocale,
  { event, when, device, securityUrl, logoUrl, productName }: TwoFactorNoticeLetter,
): { subject: string; text: string; html: string } {
  const copy = copyFor(productName)[locale];
  const subject = copy.subject[event];
  const details = [copy.when(when)];
  if (device) details.push(copy.device(device));
  const text = [
    copy.intro[event],
    '',
    ...details,
    '',
    copy.notYou,
    '',
    `${copy.button}:`,
    securityUrl,
  ].join('\n');
  const safeUrl = escapeHtml(securityUrl);
  const html = layout({
    lang: locale,
    title: subject,
    logo: { url: logoUrl, alt: productName },
    paragraphs: [
      `<p style="margin:0 0 24px;font-size:15px;line-height:22px">${escapeHtml(copy.intro[event])}</p>`,
      `<p style="margin:0 0 24px;font-size:14px;line-height:20px;color:#4b5563">${details.map((line) => escapeHtml(line)).join('<br>')}</p>`,
      `<p style="margin:0 0 24px;font-size:15px;line-height:22px">${escapeHtml(copy.notYou)}</p>`,
      `<p style="margin:0 0 24px"><a href="${safeUrl}" style="display:inline-block;padding:12px 20px;border-radius:8px;background:#4f46e5;color:#ffffff;font-weight:700;text-decoration:none">${escapeHtml(copy.button)}</a></p>`,
    ],
    footer: `${escapeHtml(copy.manual)}<br><span style="word-break:break-all">${safeUrl}</span>`,
  });
  return { subject, text, html };
}
