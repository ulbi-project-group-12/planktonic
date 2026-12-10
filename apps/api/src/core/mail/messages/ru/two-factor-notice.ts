import type { TwoFactorNoticeCopy } from '../two-factor-notice.copy.js';

/** The two-factor notice in Russian; `product` is the display name. */
export const twoFactorNoticeRu = (product: string): TwoFactorNoticeCopy => ({
  subject: {
    enabled: `Двухфакторная аутентификация включена в ${product}`,
    disabled: `Двухфакторная аутентификация отключена в ${product}`,
    'recovery-codes-reissued': `Резервные коды перевыпущены в ${product}`,
  },
  intro: {
    enabled:
      `Для вашего аккаунта в ${product} только что включили двухфакторную аутентификацию. ` +
      'Теперь при входе потребуется код из приложения-аутентификатора.',
    disabled:
      `Для вашего аккаунта в ${product} только что отключили двухфакторную аутентификацию. ` +
      'Код из приложения-аутентификатора при входе больше не потребуется.',
    'recovery-codes-reissued':
      `Резервные коды вашего аккаунта в ${product} только что перевыпустили. ` +
      'Прежние коды больше не работают.',
  },
  when: (when) => `Когда: ${when}`,
  device: (device) => `Устройство: ${device}`,
  notYou:
    'Если это были не вы, возможно, кто-то получил доступ к вашему аккаунту. ' +
    'Откройте настройки безопасности, завершите незнакомые сессии и смените пароль.',
  button: 'Открыть настройки безопасности',
  manual: 'Если кнопка не работает, скопируйте адрес в браузер:',
});
