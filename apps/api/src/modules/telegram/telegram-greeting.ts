// The reply to `/start` (UL-353). Linking an account (`/start <token>`, UL-354) is not handled
// yet: any payload gets the same greeting, and the payload is never echoed or logged. The texts
// live in the `messages/<locale>/` dictionaries (docs/i18n.md "Guards").
import { startGreetingEn } from './messages/en/start-greeting.js';
import { startGreetingRu } from './messages/ru/start-greeting.js';

/** The greeting in the user's Telegram language: Russian for `ru*`, English otherwise. */
export function startGreeting(product: string, languageCode: string | undefined): string {
  return languageCode?.toLowerCase().startsWith('ru')
    ? startGreetingRu(product)
    : startGreetingEn(product);
}
