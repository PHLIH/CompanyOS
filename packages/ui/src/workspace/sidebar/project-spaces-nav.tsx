'use client';

import { BellSimpleIcon, BellSlashIcon, CheckIcon, HashIcon, LinkSimpleIcon, LockSimpleIcon, MagnifyingGlassIcon, TrayIcon } from '@phosphor-icons/react';
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from '../../primitives/context-menu';
import { type KeyboardEvent, useCallback, useEffect, useMemo, useState } from 'react';

import { useTranslations } from '../../i18n';
import { HoverPrefetchLink } from '../../internal/components/hover-prefetch-link';
import { useIsMobile } from '../../internal/hooks';
import { openCommandPalette } from '../../internal/layout/open-command-palette';
import { cn } from '../../lib/utils';
import { uiRoutes } from '../../lib/routes';
import { Button } from '../../primitives/button';
import { CountBadge } from '../../primitives/count-badge';
import { FadedScrollArea } from '../../primitives/faded-scroll-area';
import { Kbd, KbdGroup } from '../../primitives/kbd';
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem, useSidebar } from '../../primitives/sidebar';
import { useUiPathname, useUiRouter } from '../../providers/ui-provider';
import { AddChannelDialog } from '../channels/add-channel-dialog';
import { AuthorAvatar, AuthorStack } from '../channels/author-avatar';
import { type SidebarConversation, type SidebarData, useSidebarConversations } from '../channels/channels-data';
import { isUnread, stepConversation } from '../channels/model/conversation';
import { RowTrail } from '../channels/sidebar-trail';
import { ProjectReviewNavItem } from './footer/project-review-nav';
import { ChatSectionHeading, ProjectAgentsRows } from './project-agents-nav';

/** `href`, or a page under it. A query is not part of the match. */
function isAt(pathname: string | null, href: string): boolean {
  const path = href.split('?')[0]!;
  return !!pathname && (pathname === path || pathname.startsWith(`${path}/`));
}

/** ↑/↓ move between the rows, as in a list. */
function moveFocus(event: KeyboardEvent<HTMLUListElement>) {
  if (event.altKey || (event.key !== 'ArrowDown' && event.key !== 'ArrowUp')) return;
  const rows = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('[data-sidebar="menu-button"]'));
  const index = rows.indexOf(document.activeElement as HTMLElement);
  if (index === -1) return;
  event.preventDefault();
  rows[Math.max(0, Math.min(rows.length - 1, index + (event.key === 'ArrowDown' ? 1 : -1)))]?.focus();
}

const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);

/**
 * The sidebar of Channels (flag `channels`), the Slack/Buzz order: Search
 * (⌘K) and Inbox pinned on top, then Agents (My Kortix first), Channels and
 * Direct messages. An unread channel is bold with a dot, a DM shows its
 * count, a row where an agent works shows a ticking timer. ⌥↑/↓ moves
 * between conversations, ⌥⇧↑/↓ to the next unread one.
 */
export function ProjectSpacesNav({
  projectId,
  review = true,
}: {
  projectId: string;
  /** False: Review is a button on the panel's title row (the icon rail). */
  review?: boolean;
}) {
  const t = useTranslations('channels.sidebar');
  const pathname = useUiPathname();
  const router = useUiRouter();
  const isMobile = useIsMobile();
  const { setOpenMobile } = useSidebar();
  const data = useSidebarConversations(projectId);
  const [addOpen, setAddOpen] = useState(false);
  const inboxHref = uiRoutes().channelsInbox(projectId);
  const newMessageHref = uiRoutes().newMessage(projectId);

  // Every conversation in sidebar order: ⌥↑/↓ walks it, ⌥⇧↑/↓ skips read ones.
  const order = useMemo(() => [...data.agents, ...data.channels, ...data.directs], [data]);
  const current = order.find((row) => isAt(pathname, row.href))?.spaceId ?? null;
  const step = useCallback(
    (direction: 1 | -1, unreadOnly: boolean) => {
      const next = stepConversation(order, current, direction, unreadOnly ? isUnread : undefined);
      if (next) router.push(next.href);
    },
    [order, current, router],
  );
  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (!event.altKey || event.metaKey || event.ctrlKey) return;
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
      event.preventDefault();
      step(event.key === 'ArrowDown' ? 1 : -1, event.shiftKey);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [step]);

  const closeOnPhone = () => {
    if (isMobile) setOpenMobile(false);
  };

  return (
    <FadedScrollArea fadeColor="from-background" className="h-full min-h-0">
      <SidebarMenu className="gap-px" onKeyDown={moveFocus}>
        <SidebarMenuItem>
          <SidebarMenuButton onClick={() => openCommandPalette()} className="text-sidebar-foreground gap-2 px-2" tooltip={t('search')}>
            <MagnifyingGlassIcon className="text-muted-foreground" />
            <span className="flex-1 truncate">{t('search')}</span>
            <KbdGroup className="text-muted-foreground">
              <Kbd className="font-mono">{isMac ? '⌘' : 'Ctrl'}</Kbd>
              <Kbd className="font-mono">K</Kbd>
            </KbdGroup>
          </SidebarMenuButton>
        </SidebarMenuItem>
        <SidebarMenuItem>
          <SidebarMenuButton asChild isActive={isAt(pathname, inboxHref)} className="text-sidebar-foreground gap-2 px-2" tooltip={t('inbox')}>
            <HoverPrefetchLink href={inboxHref} onClick={closeOnPhone}>
              <TrayIcon className="text-muted-foreground" />
              <span className="flex-1 truncate">{t('inbox')}</span>
              {data.inboxUnread > 0 ? <CountBadge count={data.inboxUnread} tone="waiting" /> : null}
            </HoverPrefetchLink>
          </SidebarMenuButton>
        </SidebarMenuItem>
        {review ? <ProjectReviewNavItem projectId={projectId} /> : null}

        <ProjectAgentsRows projectId={projectId} rows={data.agents} pathname={pathname} onNavigate={closeOnPhone} />

        <ChatSectionHeading label={t('channels')} actionLabel={t('addChannel')} onAction={() => setAddOpen(true)} />
        {data.error && data.channels.length === 0 ? (
          <li className="space-y-1.5 px-2 py-2">
            <p className="text-muted-foreground text-xs">{t('loadError')}</p>
            <Button variant="outline" size="xs" onClick={data.retry}>
              {t('retry')}
            </Button>
          </li>
        ) : null}
        {data.channels.map((row) => (
          <ConversationRow key={row.spaceId} row={row} data={data} active={isAt(pathname, row.href)} onNavigate={closeOnPhone} />
        ))}
        {data.ready && data.channels.length === 0 && !data.error ? (
          <li>
            <button type="button" onClick={() => setAddOpen(true)} className="text-muted-foreground hover:text-foreground px-2 py-1.5 text-left text-xs">
              {t('noChannels')}
            </button>
          </li>
        ) : null}

        <ChatSectionHeading label={t('directMessages')} actionLabel={t('newMessage')} onAction={() => { closeOnPhone(); router.push(newMessageHref); }} />
        {data.directs.map((row) => (
          <ConversationRow key={row.spaceId} row={row} data={data} active={isAt(pathname, row.href)} onNavigate={closeOnPhone} />
        ))}
      </SidebarMenu>
      <AddChannelDialog projectId={projectId} open={addOpen} onOpenChange={setAddOpen} />
    </FadedScrollArea>
  );
}

function ConversationRow({ row, data, active, onNavigate }: { row: SidebarConversation; data: SidebarData; active: boolean; onNavigate: () => void }) {
  const t = useTranslations('channels.sidebar');
  const unread = isUnread(row);
  const Glyph = row.isPrivate ? LockSimpleIcon : HashIcon;
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
    <SidebarMenuItem>
      <SidebarMenuButton asChild isActive={active} tooltip={row.name} className="text-sidebar-foreground gap-2 px-2">
        <HoverPrefetchLink href={row.href} onClick={onNavigate}>
          {row.kind === 'channel' ? (
            <Glyph aria-label={row.isPrivate ? t('privateChannel') : t('publicChannel')} className="text-muted-foreground" />
          ) : row.people.length > 1 ? (
            <AuthorStack authors={row.people.slice(0, 2)} max={2} size="xs" className="shrink-0" />
          ) : row.people[0] ? (
            <AuthorAvatar author={row.people[0]} size="xs" />
          ) : (
            <AuthorAvatar author={{ kind: 'person', id: row.spaceId, name: row.name }} size="xs" />
          )}
          <span className={cn('min-w-0 flex-1 truncate', unread && !active ? 'text-foreground font-medium' : !active && 'text-muted-foreground')}>{row.name}</span>
          {row.muted ? <BellSlashIcon aria-label={t('muted')} className="text-muted-foreground size-3.5! shrink-0" /> : null}
          <RowTrail row={row} />
        </HoverPrefetchLink>
      </SidebarMenuButton>
    </SidebarMenuItem>
      </ContextMenuTrigger>
      <ContextMenuContent className="min-w-48">
        <ContextMenuItem disabled={!unread} onSelect={() => data.markRead(row)}>
          <CheckIcon />
          {t('markRead')}
        </ContextMenuItem>
        <ContextMenuItem onSelect={() => data.setMuted(row, !row.muted)}>
          {row.muted ? <BellSimpleIcon /> : <BellSlashIcon />}
          {row.muted ? t('unmute') : t('mute')}
        </ContextMenuItem>
        <ContextMenuItem onSelect={() => void navigator.clipboard?.writeText(new URL(row.href, window.location.origin).toString())}>
          <LinkSimpleIcon />
          {t('copyLink')}
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}
