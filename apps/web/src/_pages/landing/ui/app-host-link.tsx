'use client';

import Link from 'next/link';
import type { ReactNode, SyntheticEvent } from 'react';
import { withVisitorLocale } from '../model/with-visitor-locale';

interface AppHostLinkProps {
  href: string;
  /** `href` is on the app host, not on this one. */
  external: boolean;
  className?: string;
  children: ReactNode;
}

/**
 * An entry link of the landing. On the app's own host it is the router's link. On another host
 * it is a plain anchor whose address gets the visitor's language right before the browser
 * follows it (press, key, context menu, drag), so a language picked a moment ago is not lost to a
 * refresh still on its way. Without JS it leads to the bare address.
 */
export function AppHostLink({ href, external, className, children }: AppHostLinkProps) {
  if (!external) {
    return (
      <Link href={href} className={className}>
        {children}
      </Link>
    );
  }
  const update = (event: SyntheticEvent<HTMLAnchorElement>) => {
    event.currentTarget.href = withVisitorLocale(href);
  };
  return (
    <a
      href={href}
      className={className}
      onMouseDown={update}
      onKeyDown={update}
      onContextMenu={update}
      onDragStart={update}
      onClick={update}
    >
      {children}
    </a>
  );
}
