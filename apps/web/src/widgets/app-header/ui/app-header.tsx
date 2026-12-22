'use client';

import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { Suspense, type ReactNode } from 'react';
import { Bell, Link2, LogOut, Menu, MonitorSmartphone, Settings, ShieldCheck } from 'lucide-react';
import { useQueryClient } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { WorkspaceSlug } from '@app/contracts';
import { PRODUCT_DISPLAY_NAME } from '@app/config/product';
import { DndSwitcher } from '@/features/dnd-switch';
import { LocaleSwitcher } from '@/features/locale-switch';
import { HeaderSearchField } from '@/features/search-messages';
import { ThemeSwitcher } from '@/features/theme-switch';
import { clearPendingTaskEdits } from '@/entities/task';
import { signOut, useAuthMe } from '@/shared/api';
import { routes } from '@/shared/config';
import {
  Avatar,
  BrandMark,
  Button,
  Dropdown,
  DropdownContent,
  DropdownItem,
  DropdownTrigger,
  Skeleton,
} from '@/shared/ui';

function isWorkspaceSlug(value: unknown): value is string {
  return typeof value === 'string' && WorkspaceSlug.safeParse(value).success;
}

function CompactWorkspaceSwitcher({ onClick }: { onClick: () => void }) {
  const params = useParams();
  const slug = isWorkspaceSlug(params.workspaceSlug) ? params.workspaceSlug : undefined;
  const t = useTranslations('layout.header.workspace');

  return (
    <Button
      variant="secondary"
      size="s"
      onClick={onClick}
      className="max-w-[96px] min-w-0 shrink truncate px-2 desktop-s:hidden"
      aria-label={slug ? t('current', { slug }) : t('choose')}
    >
      <span className="truncate">{slug ?? t('fallback')}</span>
    </Button>
  );
}

interface AppHeaderProps {
  onOpenMobileSidebar?: () => void;
  /** The bell and the notification center (UL-341), a widget of its own passed in by the shell. */
  notificationCenter?: ReactNode;
  /** The AI panel's button (UL-401); the shell passes it only inside a workspace. */
  aiPanel?: ReactNode;
}

export function AppHeader({ onOpenMobileSidebar, notificationCenter, aiPanel }: AppHeaderProps) {
  const router = useRouter();
  const params = useParams();
  const workspaceSlug = isWorkspaceSlug(params.workspaceSlug) ? params.workspaceSlug : undefined;
  const queryClient = useQueryClient();
  const user = useAuthMe();
  const t = useTranslations('layout.header');

  const isPending = user.isPending;

  return (
    <header className="flex h-16 items-center justify-between border-b border-line bg-surface px-4">
      <div className="flex items-center gap-2">
        {onOpenMobileSidebar ? (
          <Button
            variant="secondary"
            size="icon"
            className="desktop-s:hidden"
            aria-label={t('openMenu')}
            onClick={onOpenMobileSidebar}
          >
            <Menu className="size-5" />
          </Button>
        ) : null}
        <Link
          href={routes.workspaces()}
          className="flex items-center gap-2 rounded-button px-2 py-1 text-fg-primary outline-none focus-visible:ring-3 focus-visible:ring-brand-ring"
        >
          <BrandMark className="size-8" />
          {/* Visually hidden on a phone, still the link's accessible name: the logo is aria-hidden. */}
          <span className="sr-only text-body-s font-bold desktop-s:not-sr-only desktop-s:inline">
            {PRODUCT_DISPLAY_NAME}
          </span>
        </Link>
      </div>

      {workspaceSlug ? (
        // Search runs inside a workspace; the field reads `?q=`, so it needs a Suspense boundary.
        <Suspense>
          <HeaderSearchField
            workspaceSlug={workspaceSlug}
            className="mx-2 hidden max-w-md flex-1 desktop-s:block"
          />
        </Suspense>
      ) : null}

      <div className="flex min-w-0 items-center gap-1 desktop-s:gap-2">
        {onOpenMobileSidebar ? <CompactWorkspaceSwitcher onClick={onOpenMobileSidebar} /> : null}

        {/* On a phone the header has no room for it: the mobile menu carries the switcher. */}
        <LocaleSwitcher className={onOpenMobileSidebar ? 'hidden desktop-s:flex' : undefined} />
        {notificationCenter}
        <DndSwitcher />
        {aiPanel}
        <ThemeSwitcher />

        <Dropdown>
          <DropdownTrigger>
            <Button
              variant="secondary"
              size="m"
              className="shrink gap-0 border-transparent bg-transparent pl-0 pr-0 hover:border-transparent hover:bg-transparent active:border-transparent active:bg-transparent desktop-s:gap-1.5 desktop-s:border-line desktop-s:bg-sunken desktop-s:pl-1.5 desktop-s:pr-1.5 desktop-s:hover:border-line desktop-s:hover:bg-line desktop-s:active:border-line-strong desktop-s:active:bg-line-strong"
              aria-label={
                isPending
                  ? t('userMenu.loading')
                  : t('userMenu.label', { name: user.data?.name ?? '' })
              }
            >
              {isPending ? (
                <Skeleton className="size-8 rounded-full" />
              ) : (
                <Avatar name={user.data?.name ?? ''} size="m" />
              )}
              {isPending ? (
                <Skeleton className="hidden h-4 w-20 desktop-s:block" />
              ) : (
                <span className="hidden min-w-0 truncate desktop-s:inline">{user.data?.name}</span>
              )}
            </Button>
          </DropdownTrigger>
          <DropdownContent align="end" className="w-56">
            <DropdownItem
              onClick={() => {
                router.push(routes.profileSettings());
              }}
            >
              <Settings className="size-4" />
              {t('userMenu.profile')}
            </DropdownItem>
            <DropdownItem
              onClick={() => {
                router.push(routes.notificationSettings());
              }}
            >
              <Bell className="size-4" />
              {t('userMenu.notifications')}
            </DropdownItem>
            <DropdownItem
              onClick={() => {
                router.push(routes.devicesSettings());
              }}
            >
              <MonitorSmartphone className="size-4" />
              {t('userMenu.devices')}
            </DropdownItem>
            <DropdownItem
              onClick={() => {
                router.push(routes.securitySettings());
              }}
            >
              <ShieldCheck className="size-4" />
              {t('userMenu.security')}
            </DropdownItem>
            <DropdownItem
              onClick={() => {
                router.push(routes.linkedAccountsSettings());
              }}
            >
              <Link2 className="size-4" />
              {t('userMenu.linkedAccounts')}
            </DropdownItem>
            <DropdownItem
              danger
              onClick={() => {
                void signOut();
                clearPendingTaskEdits(queryClient);
                queryClient.clear();
              }}
            >
              <LogOut className="size-4" />
              {t('userMenu.signOut')}
            </DropdownItem>
          </DropdownContent>
        </Dropdown>
      </div>
    </header>
  );
}
