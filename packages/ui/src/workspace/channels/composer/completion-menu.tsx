'use client';

import { HashIcon, LockSimpleIcon, RobotIcon } from '@phosphor-icons/react';
import type { Editor, Range } from '@tiptap/core';
import { PluginKey } from '@tiptap/pm/state';
import { ReactRenderer } from '@tiptap/react';
import type { SuggestionOptions, SuggestionProps } from '@tiptap/suggestion';

import { cn } from '../../../lib/utils';
import { mountSuggestionMenu } from '../../../session/composer/menus/mount';
import { baseSuggestion, type MenuController } from '../../../session/composer/editor/suggestion';
import { AuthorAvatar } from '../author-avatar';
import type { CompletionItem } from './completions';

export interface CompletionMenuProps {
  items: CompletionItem[];
  selected: number;
  onPick: (item: CompletionItem) => void;
  /** Read by screen readers: "People and agents", "Channels", "Emoji". */
  label: string;
  /** Shown on a row of someone outside the conversation. */
  outsideLabel: string;
  agentLabel: string;
}

/** The floating list under the caret. Rows never move under the pointer; ↑/↓ and Enter/Tab drive it. */
export function CompletionMenu({ items, selected, onPick, label, outsideLabel, agentLabel }: CompletionMenuProps) {
  if (items.length === 0) return null;
  return (
    <div role="listbox" aria-label={label} className="bg-popover text-popover-foreground w-72 overflow-hidden rounded-lg border p-1 shadow-md">
      {items.map((item, index) => (
        <div
          key={`${item.kind}:${item.id}`}
          role="option"
          aria-selected={index === selected}
          onMouseDown={(event) => {
            event.preventDefault();
            onPick(item);
          }}
          className={cn('flex h-8 cursor-pointer items-center gap-2 rounded-md px-2 text-sm', index === selected && 'bg-accent')}
        >
          <ItemLead item={item} />
          <span className="min-w-0 flex-1 truncate">{item.kind === 'emoji' ? `:${item.label}:` : item.label}</span>
          {item.kind === 'agent' ? <RobotIcon aria-label={agentLabel} className="text-muted-foreground size-3.5 shrink-0" /> : null}
          {'member' in item && !item.member ? <span className="text-muted-foreground shrink-0 text-xs">{outsideLabel}</span> : null}
        </div>
      ))}
    </div>
  );
}

function ItemLead({ item }: { item: CompletionItem }) {
  if (item.kind === 'emoji') return <span className="flex w-5 justify-center text-base leading-none">{item.emoji}</span>;
  if (item.kind === 'space') {
    const Icon = item.isPrivate ? LockSimpleIcon : HashIcon;
    return (
      <span className="flex w-5 justify-center">
        <Icon className="text-muted-foreground size-4" />
      </span>
    );
  }
  return (
    <span className="flex w-5 justify-center">
      <AuthorAvatar author={{ kind: item.kind === 'agent' ? 'agent' : 'person', id: item.id, name: item.label, avatarUrl: item.kind === 'user' ? item.avatarUrl : null }} size="xs" />
    </span>
  );
}

export interface CompletionSource {
  char: string;
  /** The rows for a query. */
  items: (query: string) => CompletionItem[];
  /** Put the picked item in the document in place of `range`. */
  pick: (editor: Editor, range: Range, item: CompletionItem) => void;
  labels: Pick<CompletionMenuProps, 'label' | 'outsideLabel' | 'agentLabel'>;
}

/**
 * A `@tiptap/suggestion` setup for one trigger character. `ownsKeys` is true
 * while the menu has rows, so the composer's Enter selects instead of sending.
 */
export function completionSuggestion(source: CompletionSource, ownsKeys: { current: number }): Omit<SuggestionOptions<never, CompletionItem>, 'editor'> {
  let renderer: ReactRenderer<unknown, CompletionMenuProps> | null = null;
  let unmount: (() => void) | null = null;
  let rows: CompletionItem[] = [];
  let selected = 0;
  let latest: SuggestionProps<never, CompletionItem> | null = null;
  let owning = false;

  const setOwning = (next: boolean) => {
    if (next === owning) return;
    owning = next;
    ownsKeys.current += next ? 1 : -1;
  };
  const render = () => {
    if (!renderer || !latest) return;
    const props = latest;
    renderer.updateProps({ items: rows, selected, onPick: (item: CompletionItem) => props.command(item), ...source.labels });
  };
  const refresh = (props: SuggestionProps<never, CompletionItem>) => {
    latest = props;
    rows = source.items(props.query);
    selected = Math.min(selected, Math.max(0, rows.length - 1));
    setOwning(rows.length > 0);
    render();
  };

  const controller: MenuController<CompletionItem> = {
    onStart(props) {
      selected = 0;
      latest = props;
      rows = source.items(props.query);
      setOwning(rows.length > 0);
      renderer = new ReactRenderer(CompletionMenu, {
        editor: props.editor,
        props: { items: rows, selected, onPick: (item: CompletionItem) => props.command(item), ...source.labels },
      });
      unmount = mountSuggestionMenu(props as never, renderer.element as HTMLElement);
    },
    onUpdate(props) {
      refresh(props);
    },
    onKeyDown({ event }) {
      if (rows.length === 0) return false;
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        const step = event.key === 'ArrowDown' ? 1 : -1;
        selected = (selected + step + rows.length) % rows.length;
        render();
        return true;
      }
      if ((event.key === 'Enter' || event.key === 'Tab') && !event.shiftKey) {
        const item = rows[selected];
        if (item && latest) latest.command(item);
        return true;
      }
      return false;
    },
    onExit() {
      setOwning(false);
      unmount?.();
      renderer?.destroy();
      unmount = null;
      renderer = null;
      latest = null;
      rows = [];
    },
  };

  const key = new PluginKey(`channelCompletion${source.char === '@' ? 'At' : source.char === '#' ? 'Hash' : 'Colon'}`);
  return {
    ...baseSuggestion<CompletionItem>(source.char, key, controller),
    command: ({ editor, range, props }) => source.pick(editor, range, props),
  };
}
