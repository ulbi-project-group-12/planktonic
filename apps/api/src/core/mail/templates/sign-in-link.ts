import type { MailLocale } from '../mail-locale.js';
import { escapeHtml, layout } from './html.js';

export interface SignInLinkLetter {
  /** The full link, the token in its fragment. */
  url: string;
  /** The 6-digit code. */
  code: string;
  ttlMinutes: number;
  /** The product's display name; the api reads it from PRODUCT_NAME (see product-name.ts). */
  productName: string;
}

interface Copy {
  subject: (code: string) => string;
  intro: string;
  button: string;
  codeIntro: string;
  expiry: (minutes: number) => string;
  ignore: string;
  manual: string;
}

function minutesRu(minutes: number): string {
  const mod10 = minutes % 10;
  const mod100 = minutes % 100;
  if (mod10 === 1 && mod100 !== 11) return `${String(minutes)} минуту`;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return `${String(minutes)} минуты`;
  return `${String(minutes)} минут`;
}

const copyFor = (product: string): Record<MailLocale, Copy> => ({
  en: {
    subject: (code) => `${code} is your ${product} sign-in code`,
    intro: `Someone asked to sign in to ${product} with this email address.`,
    button: `Sign in to ${product}`,
    codeIntro: 'Or enter this code on the sign-in page:',
    expiry: (minutes) =>
      `The link and the code work once and expire in ${String(minutes)} minutes. ` +
      'Requesting a new letter cancels this one.',
    ignore: 'If it was not you, ignore this letter: nobody can sign in without it.',
    manual: 'If the button does not work, copy this address into your browser:',
  },
  ru: {
    subject: (code) => `${code} — код для входа в ${product}`,
    intro: `Кто-то попросил войти в ${product} с этим адресом почты.`,
    button: `Войти в ${product}`,
    codeIntro: 'Или введите этот код на странице входа:',
    expiry: (minutes) =>
      `Ссылка и код срабатывают один раз и действуют ${minutesRu(minutes)}. ` +
      'Новое письмо отменяет это.',
    ignore: 'Если это были не вы, просто удалите письмо: без него войти нельзя.',
    manual: 'Если кнопка не работает, скопируйте адрес в браузер:',
  },
});

/** The sign-in letter in `locale`: subject, plain text and HTML with the same content. */
export function signInLinkLetter(
  locale: MailLocale,
  { url, code, ttlMinutes, productName }: SignInLinkLetter,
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
