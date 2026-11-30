import type { Locale } from '@/shared/lib';
import { en } from './en';
import { type LandingDictionary, ru } from './ru';

export type { LandingDictionary };

/** One dictionary per language; adding a locale without its dictionary fails the typecheck. */
export const landingDictionaries: Record<Locale, LandingDictionary> = { ru, en };
