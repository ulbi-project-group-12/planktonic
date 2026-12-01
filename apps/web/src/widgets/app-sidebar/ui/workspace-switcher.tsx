'use client';

import { useEffect, useState, type ComponentProps } from 'react';
import { useParams, useRouter } from 'next/navigation';
import { Check, ChevronDown, HelpCircle, Plus, Search } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { WorkspaceSlug } from '@app/contracts';
import { useWorkspaces, type WorkspaceSummary } from '@/entities/workspace';
import { routes } from '@/shared/config';
import {
  Avatar,
  Button,
  Dropdown,
  DropdownContent,
  DropdownItem,
  DropdownSeparator,
  DropdownTrigger,
  Input,
  Skeleton,
} from '@/shared/ui';

function isCurrentWorkspaceSlug(value: unknown): value is string {
  return typeof value === 'string' && WorkspaceSlug.safeParse(value).success;
}

function CurrentWorkspaceTrigger({
  workspace,
  ...props
}: ComponentProps<typeof Button> & { workspace?: WorkspaceSummary }) {
  const t = useTranslations('layout.workspaceSwitcher');
  return (
    <Button variant="secondary" size="m" className="w-full justify-between gap-2 px-2" {...props}>
      {workspace ? (
        <>
          <span className="flex items-center gap-2 overflow-hidden">
            <Avatar name={workspace.name} size="m" />
            <span className="truncate">{workspace.name}</span>
          </span>
          <ChevronDown className="size-4 shrink-0 text-fg-muted" />
        </>
      ) : (
        <>
          <span className="flex items-center gap-2 overflow-hidden">
            <HelpCircle className="size-4 shrink-0 text-fg-muted" />
            <span className="truncate text-fg-muted">{t('choose')}</span>
          </span>
          <ChevronDown className="size-4 shrink-0 text-fg-muted" />
        </>
      )}
    </Button>
  );
}

export function WorkspaceSwitcher({ onWorkspaceSelect }: { onWorkspaceSelect?: () => void }) {
  const t = useTranslations('layout.workspaceSwitcher');
  const tCommon = useTranslations('common.actions');
  const router = useRouter();
  const params = useParams();
  const currentSlug = isCurrentWorkspaceSlug(params.workspaceSlug)
    ? params.workspaceSlug
    : undefined;

  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');

  useEffect(() => {
    const id = setTimeout(() => {
      setDebouncedQuery(query);
    }, 300);
    return () => {
      clearTimeout(id);
    };
  }, [query]);

  const { data, isPending, error, refetch } = useWorkspaces(debouncedQuery);
  const { data: allWorkspacesData } = useWorkspaces();
  const list = data ?? [];
  const allWorkspaces = allWorkspacesData ?? [];

  const currentWorkspace = currentSlug
    ? allWorkspaces.find((workspace) => workspace.slug === currentSlug)
    : undefined;

  const hasWorkspaces = list.length > 0;
  const triggerDisabled = !isPending && !hasWorkspaces && !debouncedQuery && !error;

  return (
    <Dropdown
      open={open}
      onOpenChange={(nextOpen) => {
        setOpen(nextOpen);
        if (!nextOpen) {
          setQuery('');
        }
      }}
    >
      <DropdownTrigger>
        <CurrentWorkspaceTrigger workspace={currentWorkspace} disabled={triggerDisabled} />
      </DropdownTrigger>
      <DropdownContent className="w-72" align="start">
        <div className="p-2">
          <Input
            placeholder={t('search')}
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
            }}
            onKeyDown={(event) => {
              // The menu reads printable keys, Home and End as its own type-ahead and navigation
              // and moves focus to an item. Keep them in the field; arrows, Tab and Escape still
              // reach the menu.
              if (event.key.length === 1 || event.key === 'Home' || event.key === 'End') {
                event.stopPropagation();
              }
              // The field is not a menu item, so the menu does not know where to go from it.
              if (event.key === 'ArrowDown') {
                event.preventDefault();
                event.currentTarget
                  .closest('[role="menu"]')
                  ?.querySelector<HTMLElement>('[role="menuitem"]')
                  ?.focus();
              }
            }}
            icon={<Search className="size-3.5" />}
            aria-label={t('search')}
          />
        </div>

        {isPending ? (
          <div className="flex flex-col gap-2 p-2">
            <Skeleton className="h-7" />
            <Skeleton className="h-7" />
            <Skeleton className="h-7" />
          </div>
        ) : error ? (
          <div className="flex flex-col gap-2 p-2">
            <p className="text-caption text-danger">{t('loadFailed')}</p>
            <Button
              type="button"
              size="s"
              onClick={() => {
                void refetch();
              }}
            >
              {tCommon('retry')}
            </Button>
          </div>
        ) : list.length === 0 ? (
          <p className="p-2 text-caption text-fg-muted">{t('empty')}</p>
        ) : (
          <div className="max-h-64 overflow-auto p-1">
            {list.map((workspace) => {
              const active = workspace.slug === currentSlug;
              return (
                <DropdownItem
                  key={workspace.slug}
                  onClick={() => {
                    router.push(routes.workspace(workspace.slug));
                    onWorkspaceSelect?.();
                  }}
                  className="justify-between"
                >
                  <span className="flex items-center gap-2 overflow-hidden">
                    <Avatar name={workspace.name} size="s" />
                    <span className="truncate">{workspace.name}</span>
                  </span>
                  {active ? <Check className="size-4 shrink-0 text-brand-primary" /> : null}
                </DropdownItem>
              );
            })}
          </div>
        )}

        <DropdownSeparator />
        <div className="p-1">
          <DropdownItem
            onClick={() => {
              router.push(routes.workspaceCreate());
            }}
          >
            <Plus className="size-4" />
            {t('create')}
          </DropdownItem>
        </div>
      </DropdownContent>
    </Dropdown>
  );
}
