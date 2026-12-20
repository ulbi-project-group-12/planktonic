import type { MailLocale } from '../mail-locale.js';
import { passwordResetEn } from '../messages/en/password-reset.js';
import { passwordResetRu } from '../messages/ru/password-reset.js';
import type { PasswordResetCopy } from '../messages/password-reset.copy.js';
import { escapeHtml, layout } from './html.js';

export interface PasswordResetLetter {
  /** Full web link; its token is in the fragment. */
  url: string;
  ttlMinutes: number;
  /** The logo lockup of the header, served from the web origin. */
  logoUrl: string;
  /** The product's display name; the api reads it from settings. */
  productName: string;
}

const copyFor = (product: string): Record<MailLocale, PasswordResetCopy> => ({
  en: passwordResetEn(product),
  ru: passwordResetRu(product),
});

/** The password reset letter in `locale`: subject, plain text and HTML with the same content. */
export function passwordResetLetter(
  locale: MailLocale,
  { url, ttlMinutes, logoUrl, productName }: PasswordResetLetter,
): { subject: string; text: string; html: string } {
  const copy = copyFor(productName)[locale];
  const subject = copy.subject;
  const text = [
    copy.intro,
    '',
    `${copy.button}:`,
    url,
    '',
    copy.expiry(ttlMinutes),
    copy.ignore,
  ].join('\n');
  const safeUrl = escapeHtml(url);
  const html = layout({
    lang: locale,
    title: subject,
    logo: { url: logoUrl, alt: productName },
    paragraphs: [
      `<p style="margin:0 0 24px;font-size:15px;line-height:22px">${escapeHtml(copy.intro)}</p>`,
      `<p style="margin:0 0 24px"><a href="${safeUrl}" style="display:inline-block;padding:12px 20px;border-radius:8px;background:#4f46e5;color:#ffffff;font-weight:700;text-decoration:none">${escapeHtml(copy.button)}</a></p>`,
      `<p style="margin:0 0 12px;font-size:14px;line-height:20px;color:#4b5563">${escapeHtml(copy.expiry(ttlMinutes))}</p>`,
      `<p style="margin:0;font-size:14px;line-height:20px;color:#4b5563">${escapeHtml(copy.ignore)}</p>`,
    ],
    footer: `${escapeHtml(copy.manual)}<br><span style="word-break:break-all">${safeUrl}</span>`,
  });
  return { subject, text, html };
}
