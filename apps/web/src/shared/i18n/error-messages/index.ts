import enErrors from '../../../../messages/en/errors.json';
import ruErrors from '../../../../messages/ru/errors.json';
import type { Locale } from '../config';
import type { Messages } from '../messages';

/**
 * Only the `errors` catalogs, for global-error: it renders without the root layout's provider
 * and must not ship every other namespace to the client.
 */
export const errorMessages: Record<Locale, Messages['errors']> = { en: enErrors, ru: ruErrors };
