'use client';

import type { ProjectSpace } from '@kortix/sdk';
import { useJoinWorkspaceSpace, useWorkspaceSpaces } from '@kortix/sdk/react';
import { HashIcon, LockSimpleIcon, MagnifyingGlassIcon, PlusIcon } from '@phosphor-icons/react';
import { type KeyboardEvent, useMemo, useState } from 'react';

import { useTranslations } from '../../i18n';
import { cn } from '../../lib/utils';
import { uiRoutes } from '../../lib/routes';
import { Badge } from '../../primitives/badge';
import { Button } from '../../primitives/button';
import { EmptyArt } from '../../primitives/empty-art';
import { EmptyState } from '../../primitives/empty-state';
import { InputGroup, InputGroupAddon, InputGroupInput } from '../../primitives/input-group';
import { Modal, ModalContent, ModalHeader, ModalTitle } from '../../primitives/modal';
import { useOptionalSidebar } from '../../primitives/sidebar';
import { Tabs, TabsList, TabsTrigger } from '../../primitives/tabs';
import { errorToast } from '../../primitives/toast';
import { useUiRouter } from '../../providers/ui-provider';
import { CreateChannelDialog } from '../spaces/create-channel-dialog';
import { matchTier } from './composer/completions';

type BrowseTab = 'all' | 'joined' | 'archived';

/** The channels a tab lists (Buzz 0.X): All = open or joined, Joined = member and live, Archived = archived and joined. */
export function browseChannels(spaces: readonly ProjectSpace[], tab: BrowseTab, query: string): ProjectSpace[] {
  const channels = spaces.filter((space) => space.kind === 'channel');
  const inTab = channels.filter((space) => {
    const member = space.is_member !== false;
    if (tab === 'archived') return !!space.archived_at && member;
    if (space.archived_at) return false;
    return tab === 'joined' ? member : true;
  });
  const q = query.trim().replace(/^#/, '');
  if (!q) return [...inTab].sort((a, b) => (a.slug ?? a.name).localeCompare(b.slug ?? b.name));
  return inTab
    .map((space) => ({ space, tier: Math.min(matchTier(space.slug ?? '', q) ?? 9, matchTier(space.name, q) ?? 9, space.description?.toLowerCase().includes(q.toLowerCase()) ? 5 : 9) }))
    .filter((entry) => entry.tier < 9)
    .sort((a, b) => a.tier - b.tier || (a.space.slug ?? '').localeCompare(b.space.slug ?? ''))
    .map((entry) => entry.space);
}

/**
 * "Add a channel" (Buzz 0.X): search or create in one field, tabs All /
 * Joined / Archived, a pinned "Create channel" row, and a hover "Join" on a
 * channel the viewer is not in. ↑/↓ move across one list, Enter opens or creates.
 */
export function AddChannelDialog({ projectId, open, onOpenChange }: { projectId: string; open: boolean; onOpenChange: (open: boolean) => void }) {
  const t = useTranslations('channels.browse');
  const router = useUiRouter();
  const sidebar = useOptionalSidebar();
  const spaces = useWorkspaceSpaces(projectId, { enabled: open });
  const [query, setQuery] = useState('');
  const [tab, setTab] = useState<BrowseTab>('all');
  const [active, setActive] = useState(0);
  const [createName, setCreateName] = useState<string | null>(null);
  const rows = useMemo(() => browseChannels(spaces.data ?? [], tab, query), [spaces.data, tab, query]);
  const trimmed = query.trim().replace(/^#/, '');
  const exact = rows.some((space) => space.slug === trimmed.toLowerCase() || space.name.toLowerCase() === trimmed.toLowerCase());
  const showCreate = tab !== 'archived' && !exact;
  const count = rows.length + (showCreate ? 1 : 0);

  const close = () => {
    onOpenChange(false);
    setQuery('');
    setTab('all');
    setActive(0);
  };
  const openChannel = (space: ProjectSpace) => {
    close();
    sidebar?.setOpenMobile(false);
    router.push(uiRoutes().channel(projectId, space.slug ?? ''));
  };
  const startCreate = () => {
    setCreateName(trimmed);
    onOpenChange(false);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (count === 0) return;
      setActive((index) => (index + (event.key === 'ArrowDown' ? 1 : -1) + count) % count);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      if (showCreate && (active === 0 || rows.length === 0)) return startCreate();
      const row = rows[showCreate ? active - 1 : active];
      if (row) openChannel(row);
    }
  };

  return (
    <>
      <Modal open={open} onOpenChange={(next) => (next ? onOpenChange(true) : close())}>
        <ModalContent className="gap-0 p-0 sm:max-w-xl">
          <ModalHeader className="px-5 pt-5 pb-3">
            <ModalTitle>{t('title')}</ModalTitle>
          </ModalHeader>
          <div className="px-5">
            <InputGroup>
              <InputGroupAddon>
                <MagnifyingGlassIcon />
              </InputGroupAddon>
              <InputGroupInput
                autoFocus
                value={query}
                placeholder={t('search')}
                aria-label={t('search')}
                onChange={(event) => {
                  setQuery(event.target.value);
                  setActive(0);
                }}
                onKeyDown={onKeyDown}
              />
            </InputGroup>
          </div>
          <Tabs value={tab} onValueChange={(value) => { setTab(value as BrowseTab); setActive(0); }} className="gap-0">
            <TabsList type="underline" size="sm" className="w-full justify-start gap-4 px-5 pt-2">
              <TabsTrigger value="all" className="w-fit flex-none">{t('all')}</TabsTrigger>
              <TabsTrigger value="joined" className="w-fit flex-none">{t('joined')}</TabsTrigger>
              <TabsTrigger value="archived" className="w-fit flex-none">{t('archived')}</TabsTrigger>
            </TabsList>
          </Tabs>
          <div role="listbox" aria-label={t('title')} className="flex h-96 flex-col overflow-y-auto px-2 py-2">
            {showCreate ? (
              <button
                type="button"
                role="option"
                aria-selected={active === 0}
                onMouseEnter={() => setActive(0)}
                onClick={startCreate}
                className={cn('flex h-12 shrink-0 items-center gap-3 rounded-md px-3 text-left text-sm', active === 0 && 'bg-accent')}
              >
                <span className="bg-card flex size-7 items-center justify-center rounded-md border">
                  <PlusIcon className="size-4" />
                </span>
                <span className="text-foreground">{trimmed ? t('createNamed', { name: trimmed }) : t('create')}</span>
              </button>
            ) : null}
            {rows.map((space, index) => (
              <ChannelRow
                key={space.space_id}
                projectId={projectId}
                space={space}
                active={active === index + (showCreate ? 1 : 0)}
                onHover={() => setActive(index + (showCreate ? 1 : 0))}
                onOpen={() => openChannel(space)}
              />
            ))}
            {rows.length === 0 && spaces.data ? (
              <div className="flex flex-1 items-center justify-center">
                <EmptyState
                  size="sm"
                  media={<EmptyArt icon={MagnifyingGlassIcon} />}
                  title={trimmed ? t('noMatch') : tab === 'archived' ? t('noArchived') : t('noJoined')}
                  description={trimmed ? t('noMatchHint') : tab === 'archived' ? t('noArchivedHint') : t('noJoinedHint')}
                />
              </div>
            ) : null}
          </div>
        </ModalContent>
      </Modal>
      <CreateChannelDialog
        projectId={projectId}
        open={createName !== null}
        initialName={createName ?? undefined}
        onOpenChange={(next) => {
          if (!next) setCreateName(null);
        }}
      />
    </>
  );
}

function ChannelRow({ projectId, space, active, onHover, onOpen }: { projectId: string; space: ProjectSpace; active: boolean; onHover: () => void; onOpen: () => void }) {
  const t = useTranslations('channels.browse');
  const join = useJoinWorkspaceSpace(projectId, space.space_id);
  const member = space.is_member !== false;
  const Glyph = space.visibility === 'private' ? LockSimpleIcon : HashIcon;
  return (
    <div
      role="option"
      aria-selected={active}
      onMouseEnter={onHover}
      className={cn('group/row relative flex h-14 shrink-0 items-center gap-3 rounded-md px-3', active && 'bg-accent')}
    >
      <button type="button" onClick={onOpen} className="flex min-w-0 flex-1 items-center gap-3 text-left after:absolute after:inset-0">
        <Glyph className="text-muted-foreground size-4 shrink-0" />
        <span className="flex min-w-0 flex-col">
          <span className="flex items-center gap-2">
            <span className="text-foreground truncate text-sm">{space.slug ?? space.name}</span>
            {space.archived_at ? <Badge size="xs" variant="outline">{t('archivedBadge')}</Badge> : null}
          </span>
          <span className="text-muted-foreground truncate text-xs">
            {[member ? t('youreIn') : null, space.description].filter(Boolean).join(' · ') || t('noDescription')}
          </span>
        </span>
      </button>
      {!member && !space.archived_at ? (
        <Button
          variant="outline"
          size="xs"
          className={cn('relative z-10 shrink-0', active ? 'flex' : 'hidden group-hover/row:flex')}
          disabled={join.isPending}
          onClick={() => join.mutate(undefined, { onSuccess: onOpen, onError: () => errorToast(t('joinFailed')) })}
        >
          {join.isPending ? t('joining') : t('join')}
        </Button>
      ) : null}
    </div>
  );
}
