'use client';

import { useTranslations } from 'next-intl';
import { PROJECT_REPOSITORY_URL } from '@/shared/config';
import { Link, Modal, Typography } from '@/shared/ui';
import { PrivacyLink } from './privacy-link';

interface TermsDialogProps {
  isShown: boolean;
  onClose: () => void;
  /** Without it the dialog is only for reading. */
  onAccept?: () => void;
}

/**
 * The full Terms of Use. The text lives in the auth message catalog
 * so both languages stay in sync; the dialog only renders the agreed structure (headings,
 * paragraphs and the acceptable-use list) inside the existing Modal.
 *
 * The primary action accepts the terms and, as the box of the registration form does, the privacy
 * policy: its label and the note above it say so. The caller is expected to check the checkbox and
 * close the dialog. Closing without it — by the secondary action, Esc, overlay click or the cross icon —
 * keeps the checkbox state unchanged.
 *
 * Any change to the text of the terms needs a new version and date in `termsDialog.revision`, in
 * both languages, and the version at the front of `TERMS_VERSIONS` in the contracts: a consent is
 * stored with it. The note about the policy is not a part of the terms.
 */
export function TermsDialog({ isShown, onClose, onAccept }: TermsDialogProps) {
  const t = useTranslations('auth');
  const tModal = useTranslations('ui.modal');

  return (
    <Modal
      isShown={isShown}
      onClose={onClose}
      title={t('register.termsDialog.title')}
      size="l"
      primaryAction={
        onAccept && { label: t('register.termsDialog.acceptAction'), onClick: onAccept }
      }
      secondaryAction={{
        label: tModal('close'),
        onClick: onClose,
      }}
    >
      <div className="flex flex-col gap-2">
        <Typography as="p" size="body-xs" color="text-secondary">
          {t('register.termsDialog.revision')}
        </Typography>
        <Typography as="p" size="body-s" color="text-secondary">
          {t.rich('register.termsDialog.operator', {
            repo: (chunks) => (
              <Link
                href={PROJECT_REPOSITORY_URL}
                target="_blank"
                rel="noopener noreferrer"
                variant="external"
              >
                {chunks}
              </Link>
            ),
          })}
        </Typography>
        <Typography as="p" size="body-s" color="text-secondary">
          {t('register.termsDialog.governingLaw')}
        </Typography>

        <Typography as="h3" size="h6" weight="700">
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
        {onAccept ? (
          <Typography
            as="p"
            size="body-s"
            color="text-secondary"
            className="border-t border-line pt-3"
          >
            {t.rich('register.termsDialog.policyNote', {
              policy: (chunks) => <PrivacyLink>{chunks}</PrivacyLink>,
            })}
          </Typography>
        ) : null}
      </div>
    </Modal>
  );
}
