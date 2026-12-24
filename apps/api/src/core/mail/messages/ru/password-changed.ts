import type { PasswordChangedCopy } from '../password-changed.copy.js';

/** "N passkeys" in Russian, with the plural form that N takes. */
function passkeysRu(count: number): string {
  const mod10 = count % 10;
  const mod100 = count % 100;
  if (mod10 === 1 && mod100 !== 11) return `${String(count)} ключ доступа`;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14))
    return `${String(count)} ключа доступа`;
  return `${String(count)} ключей доступа`;
}

/** The password-changed notice in Russian; `product` is the display name. */
export const passwordChangedRu = (product: string): PasswordChangedCopy => ({
  subject: `Пароль вашего аккаунта в ${product} изменён`,
  intro:
    `Пароль вашего аккаунта в ${product} только что изменили. ` +
    'Все существующие сессии были завершены.',
  when: (when) => `Когда: ${when}`,
  device: (device) => `Устройство: ${device}`,
  recoveryCancelled:
    'На аккаунте ожидал выполнения запрос на отключение двухфакторной аутентификации. Смена ' +
    'пароля отменила его, и двухфакторная аутентификация остаётся включённой. Если запрос ' +
    'делали вы и он всё ещё нужен, войдите с новым паролем и начните заново.',
  passkeys: passkeysRu,
  remaining: (items) => `Эти способы входа в аккаунт не изменились: ${items}.`,
  removeUnknown: 'Удалите в настройках аккаунта те, которые не узнаёте.',
  cannotRemove: (providers, count) =>
    `Вход через ${providers} пока нельзя отключить в настройках: проверьте безопасность ` +
    `${count === 1 ? 'этого аккаунта' : 'этих аккаунтов'}.`,
  notYou:
    'Если это были не вы, возможно, кто-то получил доступ к вашей почте или аккаунту. ' +
    'Откройте настройки безопасности, проверьте двухфакторную аутентификацию и устройства, ' +
    'а затем ещё раз сбросьте пароль с устройства, которому доверяете.',
  button: 'Открыть настройки безопасности',
  manual: 'Если кнопка не работает, скопируйте адрес в браузер:',
});
