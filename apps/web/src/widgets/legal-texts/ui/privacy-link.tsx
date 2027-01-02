import type { ReactNode } from 'react';
import { routes } from '@/shared/config';
import { Link } from '@/shared/ui/link';

/** Opens the privacy policy in a new tab, so that what is typed in a form stays. */
export function PrivacyLink({
  id,
  className,
  children,
}: {
  id?: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <Link
      id={id}
      href={routes.privacy()}
      target="_blank"
      rel="noopener noreferrer"
      variant="external"
      className={className}
    >
      {children}
    </Link>
  );
}
