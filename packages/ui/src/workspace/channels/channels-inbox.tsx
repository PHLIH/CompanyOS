'use client';

import { ChecksIcon, TrayIcon } from '@phosphor-icons/react';
import { useMemo, useState } from 'react';

import { useLocale, useTranslations } from '../../i18n';
import { SidebarToggle } from '../../internal/layout/sidebar-toggle';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import { EmptyArt } from '../../primitives/empty-art';
import { EmptyState } from '../../primitives/empty-state';
import { ErrorState } from '../../primitives/error-state';
import Hint from '../../primitives/hint';
import { Skeleton } from '../../primitives/skeleton';
import { useOptionalSidebar } from '../../primitives/sidebar';
import { Switch } from '../../primitives/switch';
import { Tabs, TabsList, TabsTrigger } from '../../primitives/tabs';
import { useUiRouter } from '../../providers/ui-provider';
import { AuthorAvatar } from './author-avatar';
import { type InboxEntry, type InboxTab, useChannelInbox } from './channels-data';
import { previewText } from './model/mention-tokens';
import { fullTimestamp, shortRelative } from './model/time-format';
import { useChannelDirectory } from './use-directory';

const TABS: InboxTab[] = ['all', 'threads', 'mentions', 'dms', 'reactions'];

/**
 * The Channels inbox (Buzz §9.3): mentions, replies in your threads, DMs and
 * reactions to your messages, newest first. Tabs All / Threads / Mentions /
 * DMs / Reactions and an Unread switch. A click opens the message and marks
 * it read; with Unread on, a read row leaves the list.
 */
export function ChannelsInbox({ projectId }: { projectId: string }) {
  const t = useTranslations('channels.inbox');
  const sidebar = useOptionalSidebar();
  const [tab, setTab] = useState<InboxTab>('all');
  const [unreadOnly, setUnreadOnly] = useState(false);
  const inbox = useChannelInbox(projectId, tab, unreadOnly);

  return (
    <div className="bg-background flex min-h-0 flex-1 flex-col">
      <div className="kx-titlebar-row kx-capability-titlebar flex h-12 shrink-0 items-center gap-2 px-2" data-sidebar-collapsed={sidebar?.state === 'collapsed' || undefined}>
        <SidebarToggle />
        <h1 className="text-foreground px-1 text-sm font-medium">{t('title')}</h1>
        <div className="ml-auto flex items-center gap-3 pr-2">
          <label className="text-muted-foreground flex items-center gap-2 text-xs">
            {t('unreadOnly')}
            <Switch checked={unreadOnly} onCheckedChange={setUnreadOnly} aria-label={t('unreadOnly')} />
          </label>
          <Hint label={t('markAllRead')} side="bottom">
            <Button variant="ghost" size="icon-sm" aria-label={t('markAllRead')} onClick={inbox.markAllRead} disabled={inbox.entries.every((entry) => !entry.unread)}>
              <ChecksIcon />
            </Button>
          </Hint>
        </div>
      </div>
      <Tabs value={tab} onValueChange={(value) => setTab(value as InboxTab)} className="gap-0">
        <TabsList type="underline" size="sm" className="w-full shrink-0 justify-start gap-4 overflow-x-auto px-3">
          {TABS.map((value) => (
            <TabsTrigger key={value} value={value} className="w-fit flex-none">
              {t(`tab.${value}`)}
            </TabsTrigger>
          ))}
        </TabsList>
      </Tabs>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {inbox.isLoading && inbox.entries.length === 0 ? (
          <ul className="flex flex-col">
            {[0, 1, 2, 3].map((row) => (
              <li key={row} className="flex h-16 items-center gap-3 px-3">
                <Skeleton className="size-8 rounded-full" />
                <div className="flex flex-1 flex-col gap-1.5">
                  <Skeleton className="h-3 w-40" />
                  <Skeleton className="h-3 w-2/3" />
                </div>
              </li>
            ))}
          </ul>
        ) : inbox.error && inbox.entries.length === 0 ? (
          <div className="flex h-full items-center justify-center">
            <ErrorState
              size="sm"
              title={t('loadError')}
              action={
                <Button variant="outline" size="sm" onClick={inbox.retry}>
                  {t('retry')}
                </Button>
              }
            />
          </div>
        ) : inbox.entries.length === 0 ? (
          <div className="flex h-full items-center justify-center">
            <EmptyState
              size="sm"
              media={<EmptyArt icon={TrayIcon} />}
              title={unreadOnly ? t('emptyUnreadTitle') : t('emptyTitle')}
              description={unreadOnly ? t('emptyUnreadHint') : t('emptyHint')}
              action={
                unreadOnly ? (
                  <Button variant="outline" size="sm" onClick={() => setUnreadOnly(false)}>
                    {t('showAll')}
                  </Button>
                ) : undefined
              }
            />
          </div>
        ) : (
          <ul aria-label={t('title')} className="flex flex-col py-1">
            {inbox.entries.map((entry) => (
              <InboxRow key={entry.key} projectId={projectId} entry={entry} onRead={() => inbox.markRead(entry)} />
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

function InboxRow({ projectId, entry, onRead }: { projectId: string; entry: InboxEntry; onRead: () => void }) {
  const t = useTranslations('channels.inbox');
  const router = useUiRouter();
  const locale = useLocale();
  const directory = useChannelDirectory(projectId);
  const at = new Date(entry.at);
  const now = useMemo(() => new Date(), []);
  const preview = previewText(entry.message.text, directory.name, 180);
  const actor = entry.reactionBy ?? entry.message.author;
  return (
    <li className="group/row hover:bg-hover relative flex items-start gap-3 px-3 py-2.5 transition-colors duration-fast">
      <AuthorAvatar author={actor} size="md" className="mt-0.5" />
      <button
        type="button"
        onClick={() => {
          onRead();
          router.push(entry.href);
        }}
        className="flex min-w-0 flex-1 flex-col gap-0.5 text-left after:absolute after:inset-0"
      >
        <span className="flex min-w-0 items-baseline gap-1.5 text-sm">
          <span className={cn('truncate', entry.unread ? 'text-foreground font-medium' : 'text-muted-foreground')}>
            {entry.kind === 'reaction' && entry.reactionEmoji ? t('reacted', { name: actor.name, emoji: entry.reactionEmoji }) : actor.name}
          </span>
          <span className="text-muted-foreground shrink-0 text-xs">
            {entry.kind === 'mention' ? t('mentionedIn', { place: entry.place }) : entry.kind === 'thread_reply' ? t('threadIn', { place: entry.place }) : entry.kind === 'dm' ? t('dmFrom', { place: entry.place }) : entry.place}
          </span>
          <Hint label={fullTimestamp(at, locale)} side="top">
            <time dateTime={entry.at} className="text-muted-foreground relative z-10 ml-auto shrink-0 text-xs tabular-nums">
              {shortRelative(at, now, locale, t('now'))}
            </time>
          </Hint>
        </span>
        <span className="text-muted-foreground line-clamp-2 text-sm">{preview || t('noText')}</span>
      </button>
      <span className="flex w-16 shrink-0 items-center justify-end self-center">
        {entry.unread ? (
          <>
            <Button variant="ghost" size="xs" className="relative z-10 hidden group-hover/row:flex" onClick={onRead}>
              {t('markRead')}
            </Button>
            <span aria-hidden className="bg-kortix-blue size-2 rounded-full group-hover/row:hidden" />
            <span className="sr-only">{t('unread')}</span>
          </>
        ) : null}
      </span>
    </li>
  );
}
