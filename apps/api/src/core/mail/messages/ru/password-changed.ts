import type { PasswordChangedCopy } from '../password-changed.copy.js';

/** The password-changed notice in Russian; `product` is the display name. */
export const passwordChangedRu = (product: string): PasswordChangedCopy => ({
  subject: `Пароль вашего аккаунта в ${product} изменён`,
  intro:
    `Пароль вашего аккаунта в ${product} только что изменили. ` +
    'Все существующие сессии были завершены.',
  when: (when) => `Когда: ${when}`,
  device: (device) => `Устройство: ${device}`,
  notYou:
    'Если это были не вы, возможно, кто-то получил доступ к вашей почте или аккаунту. ' +
    'Откройте настройки безопасности, проверьте двухфакторную аутентификацию и устройства, ' +
    'а затем ещё раз сбросьте пароль с устройства, которому доверяете.',
  button: 'Открыть настройки безопасности',
  manual: 'Если кнопка не работает, скопируйте адрес в браузер:',
});
