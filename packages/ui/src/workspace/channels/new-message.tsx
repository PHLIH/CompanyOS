'use client';

import { XIcon } from '@phosphor-icons/react';
import { type KeyboardEvent, useEffect, useMemo, useRef, useState } from 'react';

import { useTranslations } from '../../i18n';
import { SidebarToggle } from '../../internal/layout/sidebar-toggle';
import { cn } from '../../lib/utils';
import { uiRoutes } from '../../lib/routes';
import { useOptionalSidebar } from '../../primitives/sidebar';
import { errorToast } from '../../primitives/toast';
import { useUiRouter, useUiSearchParams } from '../../providers/ui-provider';
import { AuthorAvatar, AuthorStack } from './author-avatar';
import { useOpenDirect } from './channels-data';
import { ChannelComposer } from './composer/channel-composer';
import { matchTier } from './composer/completions';
import { MentionResolverContext } from './message-text';
import { directName } from './model/conversation';
import type { PersonEntry } from './use-directory';
import { useChannelDirectory } from './use-directory';
import { useComposerCandidates } from './channel-conversation';

/** A DM holds up to 9 people, the sender included (contract `direct_participants`). */
const MAX_RECIPIENTS = 8;

/**
 * "New message" (Buzz §8): a To: field with chips and a composer. Backspace
 * in the empty field removes the last chip. Only a send creates the DM: it
 * opens or reuses the DM with exactly these people, posts, and goes there.
 */
export function NewMessage({ projectId }: { projectId: string }) {
  const t = useTranslations('channels.newMessage');
  const router = useUiRouter();
  const sidebar = useOptionalSidebar();
  const directory = useChannelDirectory(projectId);
  const openDirect = useOpenDirect(projectId);
  const [picked, setPicked] = useState<PersonEntry[]>([]);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const candidates = useComposerCandidates(directory, null, []);
  // `?to=<user id>` (⌘K → a person): that person is already picked.
  const to = useUiSearchParams().get('to');
  const [seeded, setSeeded] = useState<string | null>(null);
  useEffect(() => {
    if (!to || seeded === to) return;
    const person = directory.people.find((candidate) => candidate.userId === to);
    if (!person) return;
    setSeeded(to);
    setPicked((current) => (current.some((other) => other.userId === to) ? current : [...current, person]));
  }, [to, seeded, directory.people]);

  const matches = useMemo(() => {
    const taken = new Set(picked.map((person) => person.userId));
    const q = query.trim();
    return directory.people
      .filter((person) => person.userId !== directory.viewerId && !taken.has(person.userId))
      .map((person) => ({ person, tier: q ? matchTier(person.name, q) : 3 }))
      .filter((entry): entry is { person: PersonEntry; tier: number } => entry.tier !== null)
      .sort((a, b) => a.tier - b.tier || a.person.name.localeCompare(b.person.name))
      .slice(0, 8)
      .map((entry) => entry.person);
  }, [directory.people, directory.viewerId, picked, query]);
  const full = picked.length >= MAX_RECIPIENTS;
  const showList = !full && (query.trim().length > 0 || picked.length === 0);

  const pick = (person: PersonEntry) => {
    setPicked((current) => [...current, person]);
    setQuery('');
    setActive(0);
    input.current?.focus();
  };
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Backspace' && !query && picked.length > 0) {
      setPicked((current) => current.slice(0, -1));
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (matches.length > 0) setActive((index) => (index + (event.key === 'ArrowDown' ? 1 : -1) + matches.length) % matches.length);
    } else if ((event.key === 'Enter' || event.key === 'Tab') && showList && matches[active]) {
      event.preventDefault();
      pick(matches[active]!);
    }
  };

  const names = directName(picked.map((person) => person.name));
  const resolver = useMemo(() => ({ name: directory.name, viewerId: directory.viewerId }), [directory.name, directory.viewerId]);
  return (
    <MentionResolverContext.Provider value={resolver}>
      <div className="bg-background flex min-h-0 flex-1 flex-col">
        <div className="kx-titlebar-row kx-capability-titlebar flex h-12 shrink-0 items-center gap-2 px-2" data-sidebar-collapsed={sidebar?.state === 'collapsed' || undefined}>
          <SidebarToggle />
          <h1 className="text-foreground px-1 text-sm font-medium">{t('title')}</h1>
        </div>
        <div className="flex flex-wrap items-center gap-1.5 border-b px-5 py-2">
          <span className="text-muted-foreground text-sm">{t('to')}</span>
          {picked.map((person) => (
            <span key={person.userId} className="bg-card flex h-7 items-center gap-1.5 rounded-full border pr-1 pl-1 text-sm">
              <AuthorAvatar author={{ kind: 'person', id: person.userId, name: person.name, avatarUrl: person.avatarUrl }} size="xs" />
              {person.name}
              <button
                type="button"
                aria-label={t('remove', { name: person.name })}
                onClick={() => setPicked((current) => current.filter((other) => other.userId !== person.userId))}
                className="text-muted-foreground hover:text-foreground flex size-5 items-center justify-center rounded-full"
              >
                <XIcon className="size-3" />
              </button>
            </span>
          ))}
          <input
            ref={input}
            autoFocus
            value={query}
            disabled={full}
            onChange={(event) => {
              setQuery(event.target.value);
              setActive(0);
            }}
            onKeyDown={onKeyDown}
            placeholder={full ? t('limit') : picked.length > 0 ? t('more') : t('placeholder')}
            aria-label={t('to')}
            role="combobox"
            aria-expanded={showList}
            aria-controls="new-message-recipients"
            className="placeholder:text-muted-foreground min-w-40 flex-1 bg-transparent py-1 text-sm outline-none"
          />
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto">
          {showList ? (
            <ul id="new-message-recipients" role="listbox" aria-label={t('to')} className="flex flex-col p-2">
              {matches.map((person, index) => (
                <li key={person.userId}>
                  <button
                    type="button"
                    role="option"
                    aria-selected={index === active}
                    onMouseEnter={() => setActive(index)}
                    onClick={() => pick(person)}
                    className={cn('flex h-10 w-full items-center gap-2.5 rounded-md px-3 text-left text-sm', index === active && 'bg-accent')}
                  >
                    <AuthorAvatar author={{ kind: 'person', id: person.userId, name: person.name, avatarUrl: person.avatarUrl }} size="sm" />
                    {person.name}
                  </button>
                </li>
              ))}
              {matches.length === 0 && query.trim() ? <li className="text-muted-foreground px-3 py-2 text-sm">{t('noMatch', { query: query.trim() })}</li> : null}
            </ul>
          ) : picked.length > 0 ? (
            <div className="flex flex-col items-start gap-3 px-5 pt-10">
              <AuthorStack authors={picked.map((person) => ({ kind: 'person' as const, id: person.userId, name: person.name, avatarUrl: person.avatarUrl }))} max={5} size="md" />
              <p className="text-muted-foreground text-sm">{t('start')}</p>
            </div>
          ) : null}
        </div>
        <ChannelComposer
          placeholder={names ? t('composer', { names }) : t('composerEmpty')}
          draftKey="kortix:channel-draft:new-message"
          candidates={candidates}
          name={directory.name}
          disabled={picked.length === 0}
          onSend={async (text) => {
            try {
              const spaceId = await openDirect({ userIds: picked.map((person) => person.userId), text });
              sidebar?.setOpenMobile(false);
              router.push(uiRoutes().direct(projectId, spaceId));
            } catch (error) {
              errorToast(t('openFailed'));
              throw error;
            }
          }}
        />
      </div>
    </MentionResolverContext.Provider>
  );
}
