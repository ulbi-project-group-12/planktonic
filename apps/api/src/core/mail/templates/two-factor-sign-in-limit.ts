import type { MailLocale } from '../mail-locale.js';
import { twoFactorSignInLimitEn } from '../messages/en/two-factor-sign-in-limit.js';
import { twoFactorSignInLimitRu } from '../messages/ru/two-factor-sign-in-limit.js';
import type { TwoFactorSignInLimitCopy } from '../messages/two-factor-sign-in-limit.copy.js';
import { escapeHtml, layout } from './html.js';

export interface TwoFactorSignInLimitLetter {
  /** The time of the refused attempt, formatted for the letter ("2026-12-10 14:32 UTC"). */
  when: string;
  /** The security settings page; opening it changes nothing. */
  securityUrl: string;
  /** The logo lockup of the header, served from the web origin. */
  logoUrl: string;
  /** The product's display name; the api reads it from PRODUCT_NAME (see product-name.ts). */
  productName: string;
}

const copyFor = (product: string): Record<MailLocale, TwoFactorSignInLimitCopy> => ({
  en: twoFactorSignInLimitEn(product),
  ru: twoFactorSignInLimitRu(product),
});

/**
 * Tells the owner that the daily limit of authenticator codes at sign-in is spent (UL-936), which
 * takes a right first factor. Carries no code, no address or device of the attempt, and one link.
 */
export function twoFactorSignInLimitLetter(
  locale: MailLocale,
  { when, securityUrl, logoUrl, productName }: TwoFactorSignInLimitLetter,
): { subject: string; text: string; html: string } {
  const copy = copyFor(productName)[locale];
  const text = [
    copy.intro,
    '',
    copy.when(when),
    '',
    copy.effect,
    '',
    copy.notYou,
    '',
    `${copy.button}:`,
    securityUrl,
  ].join('\n');
  const safeUrl = escapeHtml(securityUrl);
  const html = layout({
    lang: locale,
    title: copy.subject,
    logo: { url: logoUrl, alt: productName },
    paragraphs: [
      `<p style="margin:0 0 24px;font-size:15px;line-height:22px">${escapeHtml(copy.intro)}</p>`,
      `<p style="margin:0 0 24px;font-size:14px;line-height:20px;color:#4b5563">${escapeHtml(copy.when(when))}</p>`,
      `<p style="margin:0 0 24px;font-size:15px;line-height:22px">${escapeHtml(copy.effect)}</p>`,
      `<p style="margin:0 0 24px;font-size:15px;line-height:22px">${escapeHtml(copy.notYou)}</p>`,
      `<p style="margin:0 0 24px"><a href="${safeUrl}" style="display:inline-block;padding:12px 20px;border-radius:8px;background:#4f46e5;color:#ffffff;font-weight:700;text-decoration:none">${escapeHtml(copy.button)}</a></p>`,
    ],
    footer: `${escapeHtml(copy.manual)}<br><span style="word-break:break-all">${safeUrl}</span>`,
  });
  return { subject: copy.subject, text, html };
}
