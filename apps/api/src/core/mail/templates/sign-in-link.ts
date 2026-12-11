import type { MailLocale } from '../mail-locale.js';
import { signInLinkEn } from '../messages/en/sign-in-link.js';
import { signInLinkRu } from '../messages/ru/sign-in-link.js';
import type { SignInLinkCopy } from '../messages/sign-in-link.copy.js';
import { escapeHtml, layout } from './html.js';

export interface SignInLinkLetter {
  /** The full link, the token in its fragment. */
  url: string;
  /** The 6-digit code. */
  code: string;
  ttlMinutes: number;
  /** The logo lockup of the header, served from the web origin. */
  logoUrl: string;
  /** The product's display name; the api reads it from PRODUCT_NAME (see product-name.ts). */
  productName: string;
}

const copyFor = (product: string): Record<MailLocale, SignInLinkCopy> => ({
  en: signInLinkEn(product),
  ru: signInLinkRu(product),
});

/** The sign-in letter in `locale`: subject, plain text and HTML with the same content. */
export function signInLinkLetter(
  locale: MailLocale,
  { url, code, ttlMinutes, logoUrl, productName }: SignInLinkLetter,
): { subject: string; text: string; html: string } {
  const copy = copyFor(productName)[locale];
  const subject = copy.subject(code);
  const text = [
    copy.intro,
    '',
    `${copy.button}:`,
    url,
    '',
    copy.codeIntro,
    code,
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
      `<p style="margin:0 0 8px;font-size:15px;line-height:22px">${escapeHtml(copy.codeIntro)}</p>`,
      `<p style="margin:0 0 24px;font-size:28px;line-height:36px;font-weight:700;letter-spacing:6px;font-family:Menlo,Consolas,monospace">${escapeHtml(code)}</p>`,
      `<p style="margin:0 0 12px;font-size:14px;line-height:20px;color:#4b5563">${escapeHtml(copy.expiry(ttlMinutes))}</p>`,
      `<p style="margin:0;font-size:14px;line-height:20px;color:#4b5563">${escapeHtml(copy.ignore)}</p>`,
    ],
    footer: `${escapeHtml(copy.manual)}<br><span style="word-break:break-all">${safeUrl}</span>`,
  });
  return { subject, text, html };
}
