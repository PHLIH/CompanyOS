'use client';

import { isMyKortixAgentName, MY_KORTIX_DISPLAY_NAME } from '@kortix/shared';
import { getProject } from '@kortix/sdk';
import { contract, qk, setProjectAgentPick, useProjectConfig } from '@kortix/sdk/react';
import { CaretRightIcon, ChatsCircleIcon, NavigationArrowIcon, SlidersHorizontalIcon } from '@phosphor-icons/react';
import { useQuery } from '@tanstack/react-query';
import { useState, type ReactNode } from 'react';

import { useTranslations } from '../../../i18n';
import { AgentMark, agentDisplayName } from '../../../internal/components/agent-mark';
import { isProjectAdminPath } from '../../../internal/layout/project-capability-nav';
import { agentHref } from '../../../internal/lib/capability-tab-routes';
import { useComposerPrefillStore } from '../../../internal/stores/composer-prefill-store';
import { useWorkspaceSettingsRailStore } from '../../../internal/stores/workspace-settings-rail-store';
import { newSessionHref, uiRoutes } from '../../../lib/routes';
import { cn } from '../../../lib/utils';
import { KortixLogo } from '../../../primitives/kortix-logo';
import {
  SidebarGroup,
  SidebarGroupLabel,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarMenuSub,
  SidebarMenuSubButton,
  SidebarMenuSubItem,
} from '../../../primitives/sidebar';
import { UiLink as Link, useUiPathname, useUiSearchParams } from '../../../providers/ui-provider';
import { ProjectNavItems } from '../project-nav-items';
import { ProjectSessionList } from '../project-session-list';
import {
  AGENT_CUSTOMIZE_ROWS,
  agentCustomizeRowHref,
  currentAgentCustomizeRow,
  routePlace,
  type AgentCustomizeRowId,
  type RailPlace,
} from './place';

/** The panel's title: the agent's mark and name, or the project's name. */
export function PlaceTitle({ projectId, place }: { projectId: string; place: RailPlace }) {
  const config = useProjectConfig(projectId);
  const { data: project } = useQuery({
    queryKey: qk.project.summary(projectId),
    queryFn: () => getProject(projectId),
    ...contract('config'),
  });
  if (place.kind === 'project') {
    return <span className="text-foreground min-w-0 flex-1 truncate text-sm font-medium">{project?.name ?? ''}</span>;
  }
  const mine = isMyKortixAgentName(place.name);
  const agent = config?.agents.find((a) => a.name === place.name);
  return (
    <span className="flex min-w-0 flex-1 items-center gap-2">
      {mine ? (
        <span className="bg-sidebar-accent text-foreground flex size-5 shrink-0 items-center justify-center rounded-sm">
          <KortixLogo variant="icon" size={11} />
        </span>
      ) : (
        <AgentMark slug={place.name} />
      )}
      <span className="text-foreground truncate text-sm font-medium">
        {mine ? MY_KORTIX_DISPLAY_NAME : agentDisplayName(place.name, agent?.title)}
      </span>
    </span>
  );
}

/**
 * An agent's sidebar: New session (its composer), a Customize fold with its
 * own pages, then its sessions (pinned first) and All sessions. My Kortix is
 * built in and has no page, so it has no fold.
 */
export function AgentPlacePanel({
  projectId,
  agentName,
  filterSlot,
  onNavigate,
}: {
  projectId: string;
  agentName: string;
  /** The panel title row's right edge: the session list draws its view options there. */
  filterSlot: HTMLElement | null;
  onNavigate: () => void;
}) {
  const t = useTranslations('sidebar');
  const tRail = useTranslations('sidebar.agentRail');
  const pathname = useUiPathname();
  const search = useUiSearchParams();
  const config = useProjectConfig(projectId);
  const openAgentComposer = useAgentComposer(projectId);
  const hasPage = !isMyKortixAgentName(agentName) && !!config?.agents.some((a) => a.name === agentName && !a.platform);
  const page = agentHref(projectId, agentName);
  const routed = routePlace(pathname, projectId);
  const onPage = !!routed && routed !== 'session' && routed.kind === 'agent' && routed.name === agentName && isProjectAdminPath(pathname);
  const current: AgentCustomizeRowId | null = onPage ? currentAgentCustomizeRow(search?.toString() ?? '') : null;

  return (
    <>
      <SidebarGroup className="py-0">
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton asChild className="text-sidebar-foreground">
              <Link
                href={newSessionHref(projectId)}
                prefetch
                onClick={() => {
                  openAgentComposer(agentName);
                  onNavigate();
                }}
              >
                <span className="shrink-0">
                  <NavigationArrowIcon className="rotate-90" />
                </span>
                <span>{t('newSession')}</span>
              </Link>
            </SidebarMenuButton>
          </SidebarMenuItem>
          {hasPage ? (
            <CustomizeFold key={agentName} label={t('customize')} open={onPage}>
              {AGENT_CUSTOMIZE_ROWS.map((row) => (
                <FoldRow
                  key={row.id}
                  href={agentCustomizeRowHref(page, row)}
                  label={tRail(`agentRows.${row.id}`)}
                  active={current === row.id}
                  onNavigate={onNavigate}
                />
              ))}
            </CustomizeFold>
          ) : null}
        </SidebarMenu>
      </SidebarGroup>

      <SidebarGroup className="min-h-0 flex-1 flex-col py-0">
        <ProjectSessionList projectId={projectId} agent={agentName} hideSpaces filterSlot={filterSlot} />
      </SidebarGroup>
    </>
  );
}

/**
 * The project's sidebar: the shared pages, each behind its own flag and
 * permission (Review, Drive, Apps, Calendar, Goals) plus All sessions, then a
 * Customize fold with every workspace settings page, in its groups.
 */
export function ProjectPlacePanel({ projectId, onNavigate }: { projectId: string; onNavigate: () => void }) {
  const t = useTranslations('sidebar');
  const tRail = useTranslations('sidebar.agentRail');
  const pathname = useUiPathname() ?? '';
  const sessionsHref = uiRoutes().sessions(projectId);
  const rail = useWorkspaceSettingsRailStore((s) => (s.rail?.projectId === projectId ? s.rail : null));
  const onSettings = isProjectAdminPath(pathname);

  return (
    <>
      <SidebarGroup className="py-0">
        <SidebarGroupLabel>{tRail('shared')}</SidebarGroupLabel>
        <SidebarMenu>
          <ProjectNavItems projectId={projectId} customize={false} />
          {sessionsHref ? (
          <SidebarMenuItem>
            <SidebarMenuButton asChild isActive={pathname === sessionsHref} className="text-sidebar-foreground">
              <Link href={sessionsHref} prefetch onClick={onNavigate}>
                <span className="shrink-0">
                  <ChatsCircleIcon />
                </span>
                <span>{tRail('allSessions')}</span>
              </Link>
            </SidebarMenuButton>
          </SidebarMenuItem>
          ) : null}
        </SidebarMenu>
      </SidebarGroup>

      <SidebarGroup className="min-h-0 flex-1 overflow-y-auto py-0">
        <SidebarMenu>
          <CustomizeFold label={t('customize')} open={onSettings}>
            {(rail?.groups ?? []).map((group) => (
              <FoldGroup key={group.id} label={group.label}>
                {group.rows.map((row) => (
                  <FoldRow
                    key={row.key}
                    href={row.href}
                    label={row.label}
                    active={!row.linkOut && onSettings && pathOf(pathname) === pathOf(row.href)}
                    onNavigate={onNavigate}
                  />
                ))}
              </FoldGroup>
            ))}
          </CustomizeFold>
        </SidebarMenu>
      </SidebarGroup>
    </>
  );
}

/**
 * Opens the new-session composer on an agent without creating a session. The
 * workspace's remembered pick makes a new composer open on it at once; a
 * one-shot prefill picks it in a composer already on screen and leaves any
 * draft as it is.
 */
export function useAgentComposer(projectId: string): (agentName: string) => void {
  const setPrefill = useComposerPrefillStore((s) => s.setPrefill);
  return (agentName) => {
    setProjectAgentPick(projectId, agentName);
    setPrefill(projectId, '', { options: { agent: agentName }, restoreDraft: true });
  };
}

/**
 * The Customize row and the pages folded under it. Open while the person is
 * on one of those pages; a click on the row folds or unfolds it.
 */
function CustomizeFold({ label, open: routeOpen, children }: { label: string; open: boolean; children: ReactNode }) {
  const [toggled, setToggled] = useState<boolean | null>(null);
  const open = toggled ?? routeOpen;
  return (
    <SidebarMenuItem>
      <SidebarMenuButton
        aria-expanded={open}
        onClick={() => setToggled(!open)}
        className="text-sidebar-foreground"
      >
        <span className="shrink-0">
          <SlidersHorizontalIcon />
        </span>
        <span className="flex-1 truncate">{label}</span>
        <CaretRightIcon
          aria-hidden
          className={cn('text-muted-foreground size-3.5! shrink-0 transition-transform duration-(--duration-fast)', open && 'rotate-90')}
        />
      </SidebarMenuButton>
      {open ? <SidebarMenuSub className="mr-0 pr-0">{children}</SidebarMenuSub> : null}
    </SidebarMenuItem>
  );
}

function FoldGroup({ label, children }: { label?: string; children: ReactNode }) {
  return (
    <>
      {label ? (
        <li className="text-muted-foreground px-2 pt-2 pb-0.5 text-xs first:pt-0.5" aria-hidden>
          {label}
        </li>
      ) : null}
      {children}
    </>
  );
}

function FoldRow({ href, label, active, onNavigate }: { href: string; label: string; active: boolean; onNavigate: () => void }) {
  return (
    <SidebarMenuSubItem>
      <SidebarMenuSubButton asChild isActive={active}>
        <Link href={href} prefetch={false} onClick={onNavigate} aria-current={active ? 'page' : undefined}>
          <span className="truncate">{label}</span>
        </Link>
      </SidebarMenuSubButton>
    </SidebarMenuSubItem>
  );
}

function pathOf(href: string): string {
  return href.split(/[?#]/)[0]!.replace(/\/$/, '');
}
