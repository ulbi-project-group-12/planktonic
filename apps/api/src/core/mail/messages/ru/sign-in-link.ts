import type { SignInLinkCopy } from '../sign-in-link.copy.js';
import { minutesRu } from './minutes.js';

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
