'use client';

import dynamic from 'next/dynamic';
import { useParams, usePathname } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { useEffect, useState, type ReactNode } from 'react';
import { WorkspaceSlug } from '@app/contracts';
import { takeCatchUp, useCatchUpIntent } from '@/entities/ai-request';
import { ConnectionBanner } from '@/features/connection-status';
import { IosInstallHint } from '@/features/install-hint';
import { routes } from '@/shared/config';
import { toast } from '@/shared/ui/toast';
import { AppHeader } from '@/widgets/app-header';
import { AppSidebar, MobileNavDrawer } from '@/widgets/app-sidebar';
import { NotificationCenter } from '@/widgets/notification-center';
import { SessionGate } from './session-gate';

/** The place of the AI button while its code is on the way, so the header does not move. */
function AiPanelSlot() {
  return (
    <span data-slot="ai-panel-slot" aria-hidden className="size-9 shrink-0 desktop-s:size-10" />
  );
}

/** The same place once its code could not be loaded. "Catch me up" on a channel page says so. */
function AiPanelMissing({ workspaceSlug }: { workspaceSlug: string }) {
  const t = useTranslations('ai.panel.loadFailed');
  const intent = useCatchUpIntent(workspaceSlug);
  useEffect(() => {
    if (!intent || !takeCatchUp(workspaceSlug)) return;
    toast({ palette: 'danger', title: t('title'), description: t('hint') });
  }, [intent, workspaceSlug, t]);
  return <AiPanelSlot />;
}

// Loaded only where the deployment offers the panel. The rest of the app works without it, so a
// failed load leaves the place empty instead of breaking the page.
const AiPanel = dynamic<{ workspaceSlug: string }>(
  () =>
    import('@/widgets/ai-panel').then(
      (panel) => panel.AiPanel,
      () => AiPanelMissing,
    ),
  { ssr: false, loading: AiPanelSlot },
);

interface AppLayoutProps {
  children: ReactNode;
  /** Whether the deployment offers the AI panel (`AI_PANEL_ENABLED`). */
  aiPanel?: boolean;
}

type LayoutVariant = 'full' | 'headonly';

function getLayoutVariant(pathname: string): LayoutVariant {
  if (pathname === routes.workspaces()) return 'headonly';
  if (pathname === routes.workspaceCreate()) return 'headonly';
  if (/^\/workspaces\/[^/]+\/settings$/.test(pathname)) return 'headonly';
  if (/^\/workspaces\/[^/]+\/projects\/create$/.test(pathname)) return 'headonly';
  // The admin area is platform-wide, not workspace-wide: no workspace sidebar there.
  if (pathname === routes.admin() || pathname.startsWith(`${routes.admin()}/`)) return 'headonly';
  return 'full';
}

/** The header, the sidebar and the page. Rendered only for a signed-in visitor. */
export function AppShell({ children, aiPanel = false }: Readonly<AppLayoutProps>) {
  const pathname = usePathname();
  const variant = getLayoutVariant(pathname);
  const [sidebarWidth, setSidebarWidth] = useState(264);
  const [isMobileNavOpen, setIsMobileNavOpen] = useState(false);

  // Any navigation closes the drawer. Without this the flag survives a visit to a page without
  // the sidebar (the drawer is not mounted there) and the drawer reopens on the next page with one.
  const [lastPathname, setLastPathname] = useState(pathname);
  if (lastPathname !== pathname) {
    setLastPathname(pathname);
    setIsMobileNavOpen(false);
  }

  const showSidebar = variant === 'full';

  // The one condition that decides whether the AI button is shown: offered, and in a workspace.
  const params = useParams<{ workspaceSlug?: string }>();
  const aiWorkspace = aiPanel ? WorkspaceSlug.safeParse(params.workspaceSlug).data : undefined;

  return (
    <div className="flex h-svh flex-col overflow-hidden">
      <AppHeader
        notificationCenter={<NotificationCenter />}
        // Keyed by workspace: an open panel never carries over to another one.
        aiPanel={aiWorkspace ? <AiPanel key={aiWorkspace} workspaceSlug={aiWorkspace} /> : null}
        onOpenMobileSidebar={
          showSidebar
            ? () => {
                setIsMobileNavOpen(true);
              }
            : undefined
        }
      />
      <div className="flex flex-1 min-h-0 overflow-auto">
        {showSidebar ? (
          <>
            <AppSidebar
              width={sidebarWidth}
              onWidthChange={setSidebarWidth}
              className="sticky top-0 hidden h-[calc(100svh-4rem)] self-start desktop-s:flex"
            />
            <MobileNavDrawer open={isMobileNavOpen} onOpenChange={setIsMobileNavOpen} />
          </>
        ) : null}
        {/* The banner and the page share the column's height: the page scrolls below the banner,
            and a full-height page (the chat) fills what the banner leaves (`h-full`). Every page
            renders its own <main>, so the wrappers must not be a second one. */}
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <ConnectionBanner className="shrink-0" />
          {/* iPhone/iPad in a browser tab only: how to install the app (UL-360). */}
          <IosInstallHint className="shrink-0 rounded-none border-x-0 border-t-0" />
          <div data-slot="app-content" className="min-h-0 flex-1 overflow-auto">
            {children}
          </div>
        </div>
      </div>
    </div>
  );
}

/** Everything in the `(app)` group is behind the login: the shell mounts once the gate lets in. */
export function AppLayout({ children, aiPanel }: Readonly<AppLayoutProps>) {
  return (
    <SessionGate>
      <AppShell aiPanel={aiPanel}>{children}</AppShell>
    </SessionGate>
  );
}
