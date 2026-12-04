import type { EmailVerificationCopy } from '../email-verification.copy.js';

/** "N hours" in Russian, with the plural form that N takes. */
function hoursRu(hours: number): string {
  const mod10 = hours % 10;
  const mod100 = hours % 100;
  if (mod10 === 1 && mod100 !== 11) return `${String(hours)} час`;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return `${String(hours)} часа`;
  return `${String(hours)} часов`;
}

/** The confirmation letter in Russian; `product` is the display name. */
export const emailVerificationRu = (product: string): EmailVerificationCopy => ({
  subject: `Подтвердите почту для ${product}`,
  intro: `На этот адрес только что зарегистрировали аккаунт в ${product}. Подтвердите адрес, чтобы начать работу.`,
  button: 'Подтвердить почту',
  expiry: (hours) =>
    `Ссылка срабатывает один раз и действует ${hoursRu(hours)}. ` + 'Новое письмо отменяет это.',
  ignore:
    'Если вы не регистрировались, просто удалите письмо: без подтверждения аккаунт останется заблокированным.',
  manual: 'Если кнопка не работает, скопируйте адрес в браузер:',
});
