'use client';

import { PauseCircleIcon, PlusIcon } from '@phosphor-icons/react';

import { useTranslations } from '../../i18n';
import { AgentMark } from '../../internal/components/agent-mark';
import { HoverPrefetchLink } from '../../internal/components/hover-prefetch-link';
import { useIsMobile } from '../../internal/hooks';
import { useComposerPrefillStore } from '../../internal/stores/composer-prefill-store';
import { cn } from '../../lib/utils';
import { uiRoutes } from '../../lib/routes';
import { Button } from '../../primitives/button';
import Hint from '../../primitives/hint';
import { SidebarMenuButton, SidebarMenuItem, useSidebar } from '../../primitives/sidebar';
import { useUiRouter } from '../../providers/ui-provider';
import type { SidebarConversation } from '../channels/channels-data';
import { isUnread } from '../channels/model/conversation';
import { RowTrail } from '../channels/sidebar-trail';

/** `href`, or a page under it. */
function isAt(pathname: string | null, href: string): boolean {
  return !!pathname && (pathname === href || pathname.startsWith(`${href}/`));
}

/**
 * The Agents section of the Channels sidebar: one row per agent people call
 * (`mode: primary`), My Kortix pinned first and named "My Kortix" when the
 * workspace runs it. A row opens the person's DM with the agent; its trail
 * is the working timer, else the unread count. + asks My Kortix for a new
 * agent, with the request waiting in the composer.
 */
export function ProjectAgentsRows({
  projectId,
  rows,
  pathname,
  onNavigate,
}: {
  projectId: string;
  rows: readonly SidebarConversation[];
  pathname: string | null;
  onNavigate: () => void;
}) {
  const t = useTranslations('sidebar.agents');
  const router = useUiRouter();
  const setPrefill = useComposerPrefillStore((s) => s.setPrefill);
  const isMobile = useIsMobile();
  const { setOpenMobile } = useSidebar();
  const newAgent = () => {
    setPrefill(projectId, t('newAgentPrompt'));
    if (isMobile) setOpenMobile(false);
    router.push(`${uiRoutes().project(projectId)}/chat`);
  };
  return (
    <>
      <ChatSectionHeading label={t('title')} actionLabel={t('newAgent')} onAction={newAgent} />
      {rows.map((row) => (
        <AgentRow key={row.agentName ?? row.spaceId} row={row} active={isAt(pathname, row.href)} onNavigate={onNavigate} />
      ))}
    </>
  );
}

/** A section heading of the Channels sidebar: its name, and at the right edge a + that adds one. */
export function ChatSectionHeading({ label, actionLabel, onAction }: { label: string; actionLabel: string; onAction: () => void }) {
  return (
    <li className="text-muted-foreground flex items-center justify-between gap-1 pt-3 pr-1 pb-1 pl-2 text-xs">
      <span className="truncate">{label}</span>
      <Hint label={actionLabel} side="top">
        <Button type="button" variant="ghost" size="icon-xs" aria-label={actionLabel} onClick={onAction} className="text-muted-foreground hover:text-foreground">
          <PlusIcon className="size-3.5" />
        </Button>
      </Hint>
    </li>
  );
}

function AgentRow({ row, active, onNavigate }: { row: SidebarConversation; active: boolean; onNavigate: () => void }) {
  const t = useTranslations('sidebar.agents');
  const unread = isUnread(row);
  return (
    <SidebarMenuItem>
      <SidebarMenuButton
        asChild
        isActive={active}
        tooltip={row.name}
        className="text-sidebar-foreground gap-2 px-2 [&_[data-slot=agent-mark]>svg]:size-auto! [&_[data-slot=agent-paused]]:size-3!"
      >
        <HoverPrefetchLink href={row.href} onClick={onNavigate}>
          <AgentMark slug={row.agentName ?? row.name} size={14} label={row.name} />
          <span className={cn('min-w-0 flex-1 truncate', unread && !active ? 'text-foreground font-medium' : !active && 'text-muted-foreground')}>{row.name}</span>
          {row.paused ? <PauseCircleIcon data-slot="agent-paused" role="img" aria-label={t('paused')} className="text-muted-foreground shrink-0" /> : null}
          <RowTrail row={row} />
        </HoverPrefetchLink>
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
}
