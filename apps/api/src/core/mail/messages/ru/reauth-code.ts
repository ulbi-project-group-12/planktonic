import type { ReauthCodeCopy } from '../reauth-code.copy.js';
import { minutesRu } from './minutes.js';

/** The re-authentication code letter in Russian; `product` is the display name. */
export const reauthCodeRu = (product: string): ReauthCodeCopy => ({
  subject: (code) => `${code} — код подтверждения ${product}`,
  intro: `В вашем аккаунте ${product} попросили подтвердить, что это вы, перед изменением настроек безопасности.`,
  codeIntro: 'Введите этот код, чтобы подтвердить:',
  expiry: (minutes) =>
    `Код срабатывает один раз и действует ${minutesRu(minutes)}. Новый код отменяет этот.`,
  notYou:
    'Если это были не вы, никому не сообщайте код: возможно, вашим аккаунтом пользуется кто-то ' +
    'другой. Завершите незнакомые сеансы в настройках безопасности.',
  button: 'Открыть настройки безопасности',
  manual: 'Если кнопка не работает, скопируйте адрес в браузер:',
});
