import { useTranslations } from 'next-intl';
import type { FieldError } from 'react-hook-form';
import { CHANNEL_DESCRIPTION_MAX_LENGTH, CHANNEL_NAME_MAX_LENGTH } from '@app/contracts';
import type { ChannelValidationKey } from '../model/form-schema';

/** Translates a client-side `channelFormSchema` error into the current locale. */
export function useChannelFieldError(): (error: FieldError | undefined) => string | undefined {
  const t = useTranslations('channel.form.validation');
  return (error) => {
    if (!error?.message) return undefined;
    if (error.type === 'server') return error.message;
    const key = error.message as ChannelValidationKey;
    switch (key) {
      case 'nameTooLong':
        return t(key, { max: CHANNEL_NAME_MAX_LENGTH });
      case 'descriptionTooLong':
        return t(key, { max: CHANNEL_DESCRIPTION_MAX_LENGTH });
      case 'nameRequired':
        return t(key);
      default:
        return error.message;
    }
  };
}
