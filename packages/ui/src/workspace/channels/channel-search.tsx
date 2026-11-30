'use client';

import { useChannelSearch } from '@kortix/sdk/react';
import { useMemo } from 'react';

import { useTranslations } from '../../i18n';
import { uiRoutes } from '../../lib/routes';
import { CommandGroup, CommandItem } from '../../primitives/command';
import { AuthorAvatar } from './author-avatar';
import { authorOf } from './model/adapters';
import { previewText } from './model/mention-tokens';
import type { ChannelAuthor } from './model/types';
import { useChannelDirectory } from './use-directory';

/** A cmdk value: the row's searchable text, without the characters its selector chokes on. */
function cmdkValue(value: string): string {
  return value.replace(/["'\\[\]]/g, ' ').replace(/\s+/g, ' ').trim();
}

/** Messages search from this many characters (Buzz: relay search from 2). */
export const CHANNEL_SEARCH_MIN_CHARS = 2;

export interface ChannelSearchHit {
  key: string;
  author: ChannelAuthor;
  preview: string;
  place: string;
  href: string;
}

export interface ChannelPersonHit {
  userId: string;
  name: string;
  avatarUrl: string | null;
  href: string;
}

/**
 * The ⌘K palette's Channels half (flag `channels`): messages the person may
 * read and people to message. `query` is the palette's debounced query.
 */
export function useChannelSearchResults(projectId: string | null | undefined, query: string, enabled: boolean) {
  const q = enabled && query.trim().length >= CHANNEL_SEARCH_MIN_CHARS ? query.trim() : '';
  const search = useChannelSearch(enabled ? projectId : null, q);
  const directory = useChannelDirectory(projectId ?? '');
  return useMemo(() => {
    if (!q || !projectId || !search.data) return { messages: [] as ChannelSearchHit[], people: [] as ChannelPersonHit[], count: 0 };
    const builtin = (name: string) => directory.agents.some((agent) => agent.name === name && agent.builtin);
    const messages = search.data.messages.slice(0, 8).map((message) => {
      const space = directory.spaceById(message.space_id);
      const author = message.author_kind === 'agent'
        ? authorOf('agent', message.author_agent_name ?? 'agent', directory, directory.someone)
        : authorOf(message.author_kind, message.author_user_id ?? 'unknown', directory, directory.someone);
      const base =
        space?.kind === 'channel'
          ? uiRoutes().channel(projectId, space.slug ?? '')
          : space?.kind === 'dm' && space.dm_agent_name
            ? builtin(space.dm_agent_name)
              ? `${uiRoutes().project(projectId)}/chat`
              : uiRoutes().dm(projectId, space.dm_agent_name)
            : uiRoutes().direct(projectId, message.space_id);
      const params = new URLSearchParams();
      if (message.thread_root_id) params.set('thread', message.thread_root_id);
      params.set('message', message.message_id);
      const place = space?.kind === 'channel' ? `#${space.slug ?? space.name}` : space?.kind === 'dm' && space.dm_agent_name ? directory.agentName(space.dm_agent_name) : '';
      return { key: message.message_id, author, preview: previewText(message.text, directory.name, 120), place, href: `${base}?${params.toString()}` };
    });
    const people = search.data.people
      .filter((person) => person.user_id !== directory.viewerId)
      .slice(0, 6)
      .map((person) => ({
        userId: person.user_id,
        name: person.name,
        avatarUrl: person.avatar_url,
        href: `${uiRoutes().newMessage(projectId)}?to=${encodeURIComponent(person.user_id)}`,
      }));
    return { messages, people, count: messages.length + people.length };
  }, [q, projectId, search.data, directory]);
}

/** The Messages and People groups of the palette. `onOpen` navigates and closes it. */
export function ChannelSearchGroups({ results, onOpen }: { results: ReturnType<typeof useChannelSearchResults>; onOpen: (href: string) => void }) {
  const t = useTranslations('channels.search');
  return (
    <>
      {results.messages.length > 0 ? (
        <CommandGroup heading={t('messages')} forceMount>
          {results.messages.map((hit) => (
            <CommandItem key={hit.key} value={cmdkValue(`${hit.preview} ${hit.author.name} ${hit.place} ${hit.key}`)} onSelect={() => onOpen(hit.href)}>
              <AuthorAvatar author={hit.author} size="xs" />
              <span className="flex min-w-0 flex-1 items-baseline gap-1.5">
                <span className="text-foreground shrink-0">{hit.author.name}</span>
                <span className="text-muted-foreground min-w-0 truncate">{hit.preview}</span>
              </span>
              {hit.place ? <span className="text-muted-foreground shrink-0 text-xs">{t('messageIn', { place: hit.place })}</span> : null}
            </CommandItem>
          ))}
        </CommandGroup>
      ) : null}
      {results.people.length > 0 ? (
        <CommandGroup heading={t('people')} forceMount>
          {results.people.map((person) => (
            <CommandItem key={person.userId} value={cmdkValue(`${person.name} ${person.userId}`)} onSelect={() => onOpen(person.href)}>
              <AuthorAvatar author={{ kind: 'person', id: person.userId, name: person.name, avatarUrl: person.avatarUrl }} size="xs" />
              <span className="flex-1 truncate">{person.name}</span>
            </CommandItem>
          ))}
        </CommandGroup>
      ) : null}
    </>
  );
}
