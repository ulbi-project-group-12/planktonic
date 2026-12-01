import type { SignInLinkCopy } from '../sign-in-link.copy.js';

/** "N minutes" in Russian, with the plural form that N takes. */
function minutesRu(minutes: number): string {
  const mod10 = minutes % 10;
  const mod100 = minutes % 100;
  if (mod10 === 1 && mod100 !== 11) return `${String(minutes)} минуту`;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return `${String(minutes)} минуты`;
  return `${String(minutes)} минут`;
}

/** The sign-in letter in Russian; `product` is the display name. */
export const signInLinkRu = (product: string): SignInLinkCopy => ({
  subject: (code) => `${code} — код для входа в ${product}`,
  intro: `Кто-то попросил войти в ${product} с этим адресом почты.`,
  button: `Войти в ${product}`,
  codeIntro: 'Или введите этот код на странице входа:',
  expiry: (minutes) =>
    `Ссылка и код срабатывают один раз и действуют ${minutesRu(minutes)}. ` +
    'Новое письмо отменяет это.',
  ignore: 'Если это были не вы, просто удалите письмо: без него войти нельзя.',
  manual: 'Если кнопка не работает, скопируйте адрес в браузер:',
});
