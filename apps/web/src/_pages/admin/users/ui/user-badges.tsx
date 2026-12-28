import { useTranslations } from 'next-intl';
import { Chip } from '@/shared/ui';

export function UserBadges({
  platformRole,
  deactivatedAt,
}: Readonly<{ platformRole: string | null; deactivatedAt: string | null }>) {
  const t = useTranslations('admin.common');
  if (platformRole === null && deactivatedAt === null) return null;
  return (
    <span className="flex flex-wrap gap-1">
      {platformRole === null ? null : <Chip>{t('platformAdmin')}</Chip>}
      {deactivatedAt === null ? null : <Chip palette="danger">{t('deactivated')}</Chip>}
    </span>
  );
}
