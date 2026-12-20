import type { PasswordResetCopy } from '../password-reset.copy.js';
import { minutesRu } from './minutes.js';

/** The password reset letter in Russian; `product` is the display name. */
export const passwordResetRu = (product: string): PasswordResetCopy => ({
  subject: `Сброс пароля в ${product}`,
  intro: `Кто-то попросил сбросить пароль вашего аккаунта в ${product}.`,
  button: 'Сбросить пароль',
  expiry: (minutes) =>
    `Ссылка срабатывает один раз и действует ${minutesRu(minutes)}. ` +
    'Новое письмо отменяет эту ссылку.',
  ignore: 'Если это были не вы, просто удалите письмо: без ссылки пароль не изменится.',
  manual: 'Если кнопка не работает, скопируйте адрес в браузер:',
});
