import type { Locale } from '@app/contracts';
import { newMessageEn } from './en/new-message.js';
import { newMessageRu } from './ru/new-message.js';

const COPY: Record<Locale, string> = { en: newMessageEn, ru: newMessageRu };

/** The body of a message push that may not carry the text (`push.include_message_text`, UL-1146). */
export function newMessageCopy(locale: Locale): string {
  return COPY[locale];
}
