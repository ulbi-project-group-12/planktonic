import type { MailLocale } from '../mail-locale.js';
import { passwordChangedEn } from '../messages/en/password-changed.js';
import { passwordChangedRu } from '../messages/ru/password-changed.js';
import type { PasswordChangedCopy } from '../messages/password-changed.copy.js';
import { escapeHtml, layout } from './html.js';

export interface PasswordChangedLetter {
  /** UTC minute, formatted like the two-factor notice. */
  when: string;
  /** Browser and OS joined, or null when unknown. */
  device: string | null;
  /** The change also cancelled a started two-factor recovery. */
  recoveryCancelled: boolean;
  securityUrl: string;
  /** The logo lockup of the header, served from the web origin. */
  logoUrl: string;
  /** The product's display name; the api reads it from settings. */
  productName: string;
}

const copyFor = (product: string): Record<MailLocale, PasswordChangedCopy> => ({
  en: passwordChangedEn(product),
  ru: passwordChangedRu(product),
});

/** The password-changed security notice in `locale`; it carries no token or password. */
export function passwordChangedLetter(
  locale: MailLocale,
  { when, device, recoveryCancelled, securityUrl, logoUrl, productName }: PasswordChangedLetter,
): { subject: string; text: string; html: string } {
  const copy = copyFor(productName)[locale];
  const subject = copy.subject;
  const details = [copy.when(when)];
  if (device) details.push(copy.device(device));
  const text = [
    copy.intro,
    '',
    ...details,
    '',
    ...(recoveryCancelled ? [copy.recoveryCancelled, ''] : []),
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
      `<p style="margin:0 0 24px;font-size:15px;line-height:22px">${escapeHtml(copy.intro)}</p>`,
      `<p style="margin:0 0 24px;font-size:14px;line-height:20px;color:#4b5563">${details.map((line) => escapeHtml(line)).join('<br>')}</p>`,
      ...(recoveryCancelled
        ? [
            `<p style="margin:0 0 24px;font-size:15px;line-height:22px">${escapeHtml(copy.recoveryCancelled)}</p>`,
          ]
        : []),
      `<p style="margin:0 0 24px;font-size:15px;line-height:22px">${escapeHtml(copy.notYou)}</p>`,
      `<p style="margin:0 0 24px"><a href="${safeUrl}" style="display:inline-block;padding:12px 20px;border-radius:8px;background:#4f46e5;color:#ffffff;font-weight:700;text-decoration:none">${escapeHtml(copy.button)}</a></p>`,
    ],
    footer: `${escapeHtml(copy.manual)}<br><span style="word-break:break-all">${safeUrl}</span>`,
  });
  return { subject, text, html };
}
