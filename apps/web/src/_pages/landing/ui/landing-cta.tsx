'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { useStore } from 'zustand';
import { restoreSession, sessionStore } from '@/shared/api';
import { routes } from '@/shared/config';
import { Button, buttonClassName, type ButtonProps } from '@/shared/ui/button';
import { toast } from '@/shared/ui/toast';
import type { LandingLinks } from '../model/links';
import { AppHostLink } from './app-host-link';

/** Waits until the silent refresh in flight settles (the token is remembered per tab). */
function waitForRestore(): Promise<void> {
  return new Promise((resolve) => {
    if (sessionStore.getState().restoreStatus !== 'pending') {
      resolve();
      return;
    }
    const unsubscribe = sessionStore.subscribe((state) => {
      if (state.restoreStatus !== 'pending') {
        unsubscribe();
        resolve();
      }
    });
  });
}

interface LandingCtaProps {
  links: LandingLinks;
  size?: ButtonProps['size'];
  variant?: ButtonProps['variant'];
  fullWidth?: boolean;
  className?: string;
}

/**
 * "Sign up". When the app lives on another host, its session is out of reach from here, so this is
 * a plain link to the registration there. Nothing while registration is closed: "Log in" stands next
 * to it.
 */
export function LandingCta(props: LandingCtaProps) {
  const t = useTranslations('landing.cta');
  const { links, size = 'l', variant, fullWidth, className } = props;
  if (links.register === null) return null;
  if (!links.external) return <SameHostCta {...props} register={links.register} />;
  return (
    <AppHostLink
      href={links.register}
      external
      className={buttonClassName({ size, variant, fullWidth, className })}
    >
      {t('signUp')}
    </AppHostLink>
  );
}

/**
 * The "Sign up" button next to the app on one host (UL-153). The session lives in the tab's
 * memory plus a refresh cookie neither the server nor a proxy can read, so the choice "the app
 * or the registration" is made here, on the client: a signed-in visitor goes to the workspace
 * list, a guest — to the registration. The restore starts on mount, so by the click the answer
 * is usually already known; otherwise the button waits for it.
 */
function SameHostCta({
  register,
  size = 'l',
  variant = 'solid',
  fullWidth = false,
  className,
}: Omit<LandingCtaProps, 'links'> & { register: string }) {
  const t = useTranslations('landing.cta');
  const router = useRouter();
  const accessToken = useStore(sessionStore, (state) => state.accessToken);
  const [deciding, setDeciding] = useState(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    void restoreSession();
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const handleClick = () => {
    setDeciding(true);
    void (async () => {
      try {
        await restoreSession();
        await waitForRestore();
        // The user may have left the landing while the restore was in flight; a late push
        // would yank them away from the page they chose.
        if (!mountedRef.current) return;
        const state = sessionStore.getState();
        // A network error says nothing about the session — stay put and say so; the next
        // click retries.
        if (state.restoreStatus === 'error') {
          toast({
            palette: 'danger',
            title: t('sessionErrorTitle'),
            description: t('sessionErrorDescription'),
          });
          return;
        }
        router.push(state.accessToken !== undefined ? routes.workspaces() : register);
      } finally {
        setDeciding(false);
      }
    })();
  };

  return (
    <Button
      type="button"
      size={size}
      variant={variant}
      fullWidth={fullWidth}
      loading={deciding}
      className={className}
      onClick={() => {
        if (accessToken !== undefined) {
          router.push(routes.workspaces());
          return;
        }
        handleClick();
      }}
    >
      {t('signUp')}
    </Button>
  );
}

/** "Log in" in the button look, for the header and the hero: the login here, or the app on its
 *  own host. A real anchor, so the context menu, «open in a new tab» and screen readers work. */
export function LandingLoginButton({
  links,
  size = 'l',
  className,
}: Pick<LandingCtaProps, 'links' | 'size' | 'className'>) {
  const t = useTranslations('landing.cta');
  return (
    <AppHostLink
      href={links.login}
      external={links.external}
      className={buttonClassName({ variant: 'secondary', size, className })}
    >
      {t('logIn')}
    </AppHostLink>
  );
}
