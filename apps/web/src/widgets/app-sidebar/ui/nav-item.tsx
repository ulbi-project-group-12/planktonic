import Link from 'next/link';
import { cn } from '@/shared/lib';

export const navItemClass = cn(
  'flex items-center gap-2 rounded-button px-3 py-2 text-caption font-bold text-fg-secondary outline-none',
  'cursor-pointer',
  'hover:bg-sunken hover:text-fg-primary',
  'focus-visible:ring-3 focus-visible:ring-brand-primary/40',
  'aria-[current=page]:bg-brand-subtle aria-[current=page]:text-brand-text',
  // Disabled items are spans with aria-disabled, so the `disabled:` variant never matched them.
  'aria-disabled:pointer-events-none aria-disabled:opacity-50',
);

export interface NavItemProps {
  href?: string;
  active?: boolean;
  disabled?: boolean;
  children: React.ReactNode;
  badge?: React.ReactNode;
}

export function NavItem({ href, active, disabled, children, badge }: NavItemProps) {
  const className = cn(navItemClass, active && 'bg-brand-subtle text-brand-text');
  const content = (
    <>
      <span className="flex min-w-0 flex-1 items-center gap-2">{children}</span>
      {badge}
    </>
  );

  if (disabled || !href) {
    return (
      <span aria-current={active ? 'page' : undefined} aria-disabled className={className}>
        {content}
      </span>
    );
  }

  return (
    <Link href={href} aria-current={active ? 'page' : undefined} className={className}>
      {content}
    </Link>
  );
}
