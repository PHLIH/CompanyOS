'use client';

import { FunnelSimpleIcon, MagnifyingGlassIcon } from '@phosphor-icons/react';
import { type ReactNode, useEffect, useState } from 'react';

import { useTranslations } from '../../i18n';
import { Close } from '../../icons/close';
import { useDebounce } from '../../internal/hooks/use-debounced-value';
import { Button } from '../../primitives/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '../../primitives/dropdown-menu';
import { InputGroupSearch, InputGroupSearchIcon, InputGroupSearchInput } from '../../primitives/input-group';

/** Milliseconds between the last keystroke and the server search. */
const SEARCH_DEBOUNCE_MS = 250;

/**
 * The search field of a channel tab's toolbar (Threads, Links). The text is
 * local while typing; `onSearch` gets the settled query ('' below `minChars`),
 * and Esc clears it. A new `value` (Clear, the back button) replaces the text.
 */
export function FilterSearch({
  value,
  placeholder,
  minChars = 1,
  onSearch,
}: {
  value: string;
  placeholder: string;
  minChars?: number;
  onSearch: (q: string) => void;
}) {
  const [text, setText] = useState(value);
  const [seen, setSeen] = useState(value);
  if (value !== seen) {
    setSeen(value);
    setText(value);
  }
  const debounced = useDebounce(text.trim(), SEARCH_DEBOUNCE_MS);
  useEffect(() => {
    const q = debounced.length >= minChars ? debounced : '';
    if (q !== value) onSearch(q);
    // Only a settled keystroke searches; a new `value` resets `text` above.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [debounced]);
  return (
    <InputGroupSearch className="max-w-64 min-w-40 flex-1">
      <InputGroupSearchIcon>
        <MagnifyingGlassIcon />
      </InputGroupSearchIcon>
      <InputGroupSearchInput
        size="xs"
        type="search"
        placeholder={placeholder}
        aria-label={placeholder}
        value={text}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== 'Escape' || !text) return;
          event.stopPropagation();
          setText('');
          onSearch('');
        }}
      />
    </InputGroupSearch>
  );
}

/** The quiet "Filter" button and its menu; the children are `Facet` rows. */
export function FilterMenu({ children }: { children: ReactNode }) {
  const tf = useTranslations('spaces.view.threadFilter');
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="sm" className="text-muted-foreground hover:text-foreground">
          <FunnelSimpleIcon className="size-4 shrink-0" />
          {tf('filter')}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-56 p-1">
        {children}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export type FilterToken<K extends string> = { key: K; facet: string; label: string; icon?: ReactNode };

/** The active filters as removable tokens, then Clear. */
export function FilterTokens<K extends string>({
  tokens,
  onRemove,
  onClear,
}: {
  tokens: readonly FilterToken<K>[];
  onRemove: (key: K) => void;
  onClear: () => void;
}) {
  const tf = useTranslations('spaces.view.threadFilter');
  if (tokens.length === 0) return null;
  return (
    <>
      {tokens.map((token) => (
        <Button
          key={token.key}
          variant="secondary"
          size="xs"
          aria-label={tf('remove', { facet: token.facet, value: token.label })}
          onClick={() => onRemove(token.key)}
          className="max-w-48 gap-1.5"
        >
          {token.icon}
          <span className="min-w-0 truncate">{token.label}</span>
          <Close className="text-muted-foreground size-3.5 shrink-0" />
        </Button>
      ))}
      <Button variant="ghost" size="xs" onClick={onClear} className="text-muted-foreground">
        {tf('clear')}
      </Button>
    </>
  );
}

/** A facet row: its name, its current value muted on the right, its choices in a submenu. */
export function Facet({ label, value, wide, children }: { label: string; value: string; wide?: boolean; children: ReactNode }) {
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger>
        <span className="min-w-0 flex-1 truncate">{label}</span>
        <span className="text-muted-foreground max-w-24 truncate text-xs">{value}</span>
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent className={wide ? 'max-h-80 w-56 overflow-y-auto p-1' : 'w-48 p-1'}>
        {children}
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}
