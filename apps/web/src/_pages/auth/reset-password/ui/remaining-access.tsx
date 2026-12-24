import { useTranslations } from 'next-intl';
import type { PasswordResetConfirmResponse } from '@app/contracts';
import { Typography } from '@/shared/ui';

const PROVIDER_NAMES: Partial<Record<string, string>> = {
  github: 'GitHub',
  google: 'Google',
  apple: 'Apple',
};

/**
 * What still opens the account after the reset (UL-918), in the words of the letter; nothing when
 * only the password does. The settings remove passkeys and the GitHub link, no other provider.
 */
export function RemainingAccess({
  remaining: { passkeys, linked },
}: {
  remaining: NonNullable<PasswordResetConfirmResponse['remaining']>;
}) {
  const t = useTranslations('auth.resetPassword.success');
  const name = (provider: string) => PROVIDER_NAMES[provider] ?? provider;
  const items = [
    ...(passkeys > 0 ? [t('passkeys', { count: passkeys })] : []),
    ...linked.map(name),
  ];
  if (items.length === 0) return null;
  const fixed = linked.filter((provider) => provider !== 'github');
  const sentences = [
    t('remaining', { items: items.join('; ') }),
    ...(passkeys > 0 || fixed.length < linked.length ? [t('removeUnknown')] : []),
    ...(fixed.length > 0
      ? [t('cannotRemove', { providers: fixed.map(name).join(', '), count: fixed.length })]
      : []),
  ];
  return (
    <Typography as="p" size="body-s" color="text-secondary" className="text-center wrap-anywhere">
      {sentences.join(' ')}
    </Typography>
  );
}
