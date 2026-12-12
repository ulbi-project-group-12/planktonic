import type { MailLocale } from '../mail-locale.js';
import { reauthCodeEn } from '../messages/en/reauth-code.js';
import type { ReauthCodeCopy } from '../messages/reauth-code.copy.js';
import { reauthCodeRu } from '../messages/ru/reauth-code.js';
import { escapeHtml, layout } from './html.js';

export interface ReauthCodeLetter {
  /** The 6-digit code. */
  code: string;
  ttlMinutes: number;
  /** The security settings page the recipient opens when the request was not theirs. */
  securityUrl: string;
  /** The logo lockup of the header, served from the web origin. */
  logoUrl: string;
  /** The product's display name; the api reads it from PRODUCT_NAME (see product-name.ts). */
  productName: string;
}

const copyFor = (product: string): Record<MailLocale, ReauthCodeCopy> => ({
  en: reauthCodeEn(product),
  ru: reauthCodeRu(product),
});

/**
 * The re-authentication code letter of UL-484 in `locale`: a passwordless account confirms it is
 * its owner before a sensitive change. It carries the code and a "this was not me" path.
 */
export function reauthCodeLetter(
  locale: MailLocale,
  { code, ttlMinutes, securityUrl, logoUrl, productName }: ReauthCodeLetter,
): { subject: string; text: string; html: string } {
  const copy = copyFor(productName)[locale];
  const subject = copy.subject(code);
  const text = [
    copy.intro,
    '',
    copy.codeIntro,
    code,
    '',
    copy.expiry(ttlMinutes),
    '',
    copy.notYou,
    `${copy.button}:`,
    securityUrl,
  ].join('\n');
  const safeUrl = escapeHtml(securityUrl);
  const html = layout({
    lang: locale,
    title: subject,
    logo: { url: logoUrl, alt: productName },
    paragraphs: [
      `<p style="margin:0 0 24px;font-size:15px;line-height:22px">${escapeHtml(copy.intro)}</p>`,
      `<p style="margin:0 0 8px;font-size:15px;line-height:22px">${escapeHtml(copy.codeIntro)}</p>`,
      `<p style="margin:0 0 24px;font-size:28px;line-height:36px;font-weight:700;letter-spacing:6px;font-family:Menlo,Consolas,monospace">${escapeHtml(code)}</p>`,
      `<p style="margin:0 0 24px;font-size:14px;line-height:20px;color:#4b5563">${escapeHtml(copy.expiry(ttlMinutes))}</p>`,
      `<p style="margin:0 0 24px;font-size:15px;line-height:22px">${escapeHtml(copy.notYou)}</p>`,
      `<p style="margin:0 0 24px"><a href="${safeUrl}" style="display:inline-block;padding:12px 20px;border-radius:8px;background:#4f46e5;color:#ffffff;font-weight:700;text-decoration:none">${escapeHtml(copy.button)}</a></p>`,
    ],
    footer: `${escapeHtml(copy.manual)}<br><span style="word-break:break-all">${safeUrl}</span>`,
  });
  return { subject, text, html };
}
