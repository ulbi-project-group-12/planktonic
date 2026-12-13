'use client';

import { useTranslations } from 'next-intl';
import { Modal, Typography } from '@/shared/ui';

interface TermsDialogProps {
  isShown: boolean;
  onClose: () => void;
}

/**
 * The full Terms of Use for email registration. The text lives in the auth message catalog
 * so both languages stay in sync; the dialog only renders the agreed structure (headings,
 * paragraphs and the acceptable-use list) inside the existing Modal.
 */
export function TermsDialog({ isShown, onClose }: TermsDialogProps) {
  const t = useTranslations('auth');

  return (
    <Modal
      isShown={isShown}
      onClose={onClose}
      title={t('register.termsDialog.title')}
      size="l"
      primaryAction={{
        label: t('register.termsDialog.closeAction'),
        onClick: onClose,
      }}
    >
      <div className="flex flex-col gap-2">
        <Typography as="h3" size="h6" weight="700" className="first:mt-0">
          {t('register.termsDialog.section1.title')}
        </Typography>
        <Typography as="p" size="body-s" color="text-secondary">
          {t('register.termsDialog.section1.paragraph1')}
        </Typography>

        <Typography as="h3" size="h6" weight="700">
          {t('register.termsDialog.section2.title')}
        </Typography>
        <Typography as="p" size="body-s" color="text-secondary">
          {t('register.termsDialog.section2.paragraph1')}
        </Typography>

        <Typography as="h3" size="h6" weight="700">
          {t('register.termsDialog.section3.title')}
        </Typography>
        <Typography as="p" size="body-s" color="text-secondary">
          {t('register.termsDialog.section3.intro')}
        </Typography>
        <ul className="list-disc space-y-1 pl-5">
          <li>
            <Typography as="span" size="body-s" color="text-secondary">
              {t('register.termsDialog.section3.item1')}
            </Typography>
          </li>
          <li>
            <Typography as="span" size="body-s" color="text-secondary">
              {t('register.termsDialog.section3.item2')}
            </Typography>
          </li>
          <li>
            <Typography as="span" size="body-s" color="text-secondary">
              {t('register.termsDialog.section3.item3')}
            </Typography>
          </li>
          <li>
            <Typography as="span" size="body-s" color="text-secondary">
              {t('register.termsDialog.section3.item4')}
            </Typography>
          </li>
          <li>
            <Typography as="span" size="body-s" color="text-secondary">
              {t('register.termsDialog.section3.item5')}
            </Typography>
          </li>
          <li>
            <Typography as="span" size="body-s" color="text-secondary">
              {t('register.termsDialog.section3.item6')}
            </Typography>
          </li>
        </ul>

        <Typography as="h3" size="h6" weight="700">
          {t('register.termsDialog.section4.title')}
        </Typography>
        <Typography as="p" size="body-s" color="text-secondary">
          {t('register.termsDialog.section4.paragraph1')}
        </Typography>
        <Typography as="p" size="body-s" color="text-secondary">
          {t('register.termsDialog.section4.paragraph2')}
        </Typography>
        <Typography as="p" size="body-s" color="text-secondary">
          {t('register.termsDialog.section4.paragraph3')}
        </Typography>

        <Typography as="h3" size="h6" weight="700">
          {t('register.termsDialog.section5.title')}
        </Typography>
        <Typography as="p" size="body-s" color="text-secondary">
          {t('register.termsDialog.section5.paragraph1')}
        </Typography>
        <Typography as="p" size="body-s" color="text-secondary">
          {t('register.termsDialog.section5.paragraph2')}
        </Typography>

        <Typography as="h3" size="h6" weight="700">
          {t('register.termsDialog.section6.title')}
        </Typography>
        <Typography as="p" size="body-s" color="text-secondary">
          {t('register.termsDialog.section6.paragraph1')}
        </Typography>

        <Typography as="h3" size="h6" weight="700">
          {t('register.termsDialog.section7.title')}
        </Typography>
        <Typography as="p" size="body-s" color="text-secondary">
          {t('register.termsDialog.section7.paragraph1')}
        </Typography>

        <Typography as="h3" size="h6" weight="700">
          {t('register.termsDialog.section8.title')}
        </Typography>
        <Typography as="p" size="body-s" color="text-secondary">
          {t('register.termsDialog.section8.paragraph1')}
        </Typography>
        <Typography as="p" size="body-s" color="text-secondary">
          {t('register.termsDialog.section8.paragraph2')}
        </Typography>
      </div>
    </Modal>
  );
}
