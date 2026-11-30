'use client';

import {
  ArrowClockwiseIcon,
  ChatCircleIcon,
  CopyIcon,
  DotsThreeIcon,
  EnvelopeSimpleIcon,
  LinkSimpleIcon,
  PencilSimpleIcon,
  PulseIcon,
  RobotIcon,
  SmileyIcon,
  TrashIcon,
  WarningCircleIcon,
} from '@phosphor-icons/react';
import { memo, type ReactNode, useCallback, useContext, useState } from 'react';

import { useTranslations } from '../../i18n';
import { SolidCheckIcon } from '../../internal/icons/solid-check-icon';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger } from '../../primitives/context-menu';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '../../primitives/dropdown-menu';
import { EmojiPicker } from '../../primitives/emoji-picker';
import Hint from '../../primitives/hint';
import { Popover, PopoverContent, PopoverTrigger } from '../../primitives/popover';
import { AuthorAvatar, AuthorStack } from './author-avatar';
import { MentionResolverContext, MessageText } from './message-text';
import { reactorNames } from './model/conversation';
import { plainMentions } from './model/mention-tokens';
import { clockTime, fullTimestamp, gutterTime } from './model/time-format';
import { isEmojiOnly } from './model/timeline';
import type { AgentRunView, ChannelAuthor, MessageView, ReactionView } from './model/types';
import { TypingDots } from './typing-dots';

/** The emoji one click away on the hover bar (Buzz 0.X). */
export const QUICK_REACTIONS = ['👍', '❤️', '😂', '🎉'] as const;

/** How long a copied link's check stays (Buzz: 1.5 s, no toast). */
const COPIED_MS = 1_500;

/** What a row can do. A view wires these to the SDK; a missing one hides its control. */
export interface MessageActions {
  react: (message: MessageView, emoji: string, add: boolean) => void;
  reply?: (message: MessageView) => void;
  /** The message's link, absolute. */
  linkOf: (message: MessageView) => string;
  edit?: (message: MessageView) => void;
  remove?: (message: MessageView) => void;
  markUnread?: (message: MessageView) => void;
  /** Opens the agent's session behind a post ("View activity"). */
  viewActivity?: (sessionId: string) => void;
  openAuthor?: (author: ChannelAuthor) => void;
  retrySend?: (message: MessageView) => void;
  stopRun?: (run: AgentRunView) => void;
  retryRun?: (run: AgentRunView) => void;
}

export interface MessageRowProps {
  message: MessageView;
  continued: boolean;
  viewerId: string | null;
  locale: string;
  actions: MessageActions;
  /** In the thread panel: no reply summary, no "Reply in thread". */
  inThread?: boolean;
  /** The row whose thread is open beside the list. */
  selected?: boolean;
  /** The row being edited in the composer. */
  editing?: boolean;
  /** Replies the viewer has not read. */
  unreadReplies?: boolean;
  /** Agent runs this message started: working agents show on the reply summary, a failure on the row. */
  runs?: readonly AgentRunView[];
  /** Briefly washed after a jump to this message. */
  highlighted?: boolean;
}

export const MessageRow = memo(function MessageRow(props: MessageRowProps) {
  const { message, continued, locale, actions, inThread, selected, editing, highlighted } = props;
  const t = useTranslations('channels.message');
  const [menuOpen, setMenuOpen] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const own = message.author.kind === 'person' && message.author.id === props.viewerId;
  const created = new Date(message.createdAt);
  const failedRuns = (props.runs ?? []).filter((run) => run.state === 'failed' && run.triggerMessageId === message.id);
  const pinnedBar = menuOpen || pickerOpen;
  const row = (
    <div
      data-message-id={message.id}
      data-message-seq={message.seq}
      data-selected={selected || undefined}
      className={cn(
        'group/message relative flex gap-2.5 px-5 transition-colors duration-fast',
        continued ? 'py-0.5' : 'pt-2 pb-0.5',
        'hover:bg-hover',
        (selected || pinnedBar) && 'bg-hover',
        editing && 'bg-kortix-yellow/10',
        highlighted && 'bg-kortix-blue/10',
        message.delivery === 'sending' && 'opacity-60',
      )}
    >
      <div className="flex w-9 shrink-0 justify-center">
        {continued ? (
          <Hint label={fullTimestamp(created, locale)} side="top">
            <time
              dateTime={message.createdAt}
              className="text-muted-foreground pt-0.5 text-xs leading-5 tabular-nums opacity-0 group-hover/message:opacity-100 group-focus-within/message:opacity-100"
            >
              {gutterTime(created, locale)}
            </time>
          </Hint>
        ) : (
          <button
            type="button"
            className="mt-0.5 h-fit rounded-full"
            aria-label={message.author.name}
            onClick={actions.openAuthor ? () => actions.openAuthor?.(message.author) : undefined}
          >
            <AuthorAvatar author={message.author} size="lg" />
          </button>
        )}
      </div>
      <div className="min-w-0 flex-1">
        {continued ? (
          <span className="sr-only">{message.author.name}</span>
        ) : (
          <Byline message={message} locale={locale} actions={actions} />
        )}
        <MessageText text={message.text} edited={!!message.editedAt} large={isEmojiOnly(message.text)} />
        {message.attachments.length > 0 ? <Attachments message={message} /> : null}
        {message.delivery === 'failed' ? (
          <div className="text-muted-foreground mt-1 flex items-center gap-1.5 text-xs">
            <WarningCircleIcon className="text-kortix-red size-3.5" />
            {t('sendFailed')}
            {actions.retrySend ? (
              <Button variant="ghost" size="xs" onClick={() => actions.retrySend?.(message)}>
                <ArrowClockwiseIcon />
                {t('retry')}
              </Button>
            ) : null}
          </div>
        ) : null}
        {message.reactions.length > 0 ? <ReactionPills message={message} actions={actions} /> : null}
        {!inThread && (message.replyCount > 0 || (props.runs ?? []).some(isActiveRun)) ? (
          <ReplySummary message={message} unread={!!props.unreadReplies} runs={props.runs ?? []} onOpen={actions.reply ? () => actions.reply?.(message) : undefined} />
        ) : null}
        {failedRuns.map((run) => (
          <RunFailure key={run.id} run={run} actions={actions} />
        ))}
      </div>
      {message.delivery ? null : (
        <HoverBar
          message={message}
          own={own}
          inThread={inThread}
          actions={actions}
          pinned={pinnedBar}
          menuOpen={menuOpen}
          setMenuOpen={setMenuOpen}
          pickerOpen={pickerOpen}
          setPickerOpen={setPickerOpen}
        />
      )}
    </div>
  );
  if (message.delivery) return row;
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>{row}</ContextMenuTrigger>
      <ContextMenuContent className="min-w-52">
        <MessageMenuItems message={message} own={own} inThread={inThread} actions={actions} kind="context" />
      </ContextMenuContent>
    </ContextMenu>
  );
});

function isActiveRun(run: AgentRunView): boolean {
  return run.state === 'queued' || run.state === 'working';
}

/** Name (an agent's with the robot glyph), then the time. "View activity" on an agent post. */
function Byline({ message, locale, actions }: { message: MessageView; locale: string; actions: MessageActions }) {
  const t = useTranslations('channels.message');
  const created = new Date(message.createdAt);
  const isAgent = message.author.kind === 'agent';
  return (
    <div className="flex min-w-0 items-baseline gap-1.5 leading-5">
      <button
        type="button"
        onClick={actions.openAuthor ? () => actions.openAuthor?.(message.author) : undefined}
        className={cn('text-foreground flex min-w-0 items-center gap-1 truncate text-sm font-medium', actions.openAuthor && 'hover:underline')}
      >
        {isAgent ? <RobotIcon aria-label={t('agent')} className="text-muted-foreground size-3.5 shrink-0" /> : null}
        <span className="truncate">{message.author.name}</span>
      </button>
      <Hint label={fullTimestamp(created, locale)} side="top">
        <time dateTime={message.createdAt} className="text-muted-foreground shrink-0 text-xs tabular-nums">
          {clockTime(created, locale)}
        </time>
      </Hint>
      {isAgent && message.sessionId && actions.viewActivity ? (
        <button
          type="button"
          onClick={() => actions.viewActivity?.(message.sessionId!)}
          className="text-muted-foreground hover:text-foreground shrink-0 text-xs transition-colors duration-fast"
        >
          {t('viewActivity')}
        </button>
      ) : null}
      {message.delivery === 'sending' ? <span className="text-muted-foreground text-xs">{t('sending')}</span> : null}
    </div>
  );
}

function Attachments({ message }: { message: MessageView }) {
  return (
    <ul className="mt-1.5 flex flex-wrap gap-1.5">
      {message.attachments.map((file, index) => (
        <li key={`${file.name}-${index}`}>
          {file.url ? (
            <a
              href={file.url}
              target="_blank"
              rel="noreferrer"
              className="bg-card hover:bg-hover flex max-w-72 items-center gap-2 rounded-md border px-2.5 py-1.5 text-sm transition-colors duration-fast"
            >
              <span className="truncate">{file.name}</span>
            </a>
          ) : (
            <span className="bg-card flex max-w-72 items-center gap-2 rounded-md border px-2.5 py-1.5 text-sm">
              <span className="truncate">{file.name}</span>
            </span>
          )}
        </li>
      ))}
    </ul>
  );
}

/* ── Hover bar and menus ───────────────────────────────────────────────── */

function HoverBar({
  message,
  own,
  inThread,
  actions,
  pinned,
  menuOpen,
  setMenuOpen,
  pickerOpen,
  setPickerOpen,
}: {
  message: MessageView;
  own: boolean;
  inThread?: boolean;
  actions: MessageActions;
  pinned: boolean;
  menuOpen: boolean;
  setMenuOpen: (open: boolean) => void;
  pickerOpen: boolean;
  setPickerOpen: (open: boolean) => void;
}) {
  const t = useTranslations('channels.message');
  const [copied, setCopied] = useState(false);
  const copyLink = useCallback(() => {
    void navigator.clipboard?.writeText(actions.linkOf(message)).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), COPIED_MS);
    });
  }, [actions, message]);
  return (
    <div
      role="toolbar"
      aria-label={t('actions')}
      className={cn(
        'bg-popover absolute -top-4 right-4 z-10 flex items-center gap-0.5 rounded-lg border p-0.5 shadow-xs',
        pinned ? 'flex' : 'hidden group-hover/message:flex group-focus-within/message:flex',
      )}
    >
      {QUICK_REACTIONS.map((emoji) => {
        const mine = message.reactions.some((reaction) => reaction.emoji === emoji && reaction.mine);
        return (
          <Hint key={emoji} label={t('reactWith', { emoji })} side="top">
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={t('reactWith', { emoji })}
              aria-pressed={mine}
              onClick={() => actions.react(message, emoji, !mine)}
              className="text-base"
            >
              {emoji}
            </Button>
          </Hint>
        );
      })}
      <ReactionPicker open={pickerOpen} onOpenChange={setPickerOpen} onPick={(emoji) => actions.react(message, emoji, true)}>
        <Button variant="ghost" size="icon-sm" aria-label={t('addReaction')} className="[&_svg]:size-4">
          <SmileyIcon />
        </Button>
      </ReactionPicker>
      <span aria-hidden className="bg-border mx-0.5 h-4 w-px" />
      {!inThread && actions.reply ? (
        <BarButton label={t('replyInThread')} onClick={() => actions.reply?.(message)}>
          <ChatCircleIcon />
        </BarButton>
      ) : null}
      <BarButton label={copied ? t('linkCopied') : t('copyLink')} onClick={copyLink}>
        {copied ? <SolidCheckIcon /> : <LinkSimpleIcon />}
      </BarButton>
      <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
        <Hint label={t('more')} side="top">
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon-sm" aria-label={t('more')} className="[&_svg]:size-4">
              <DotsThreeIcon />
            </Button>
          </DropdownMenuTrigger>
        </Hint>
        <DropdownMenuContent align="end" className="min-w-52">
          <MessageMenuItems message={message} own={own} inThread={inThread} actions={actions} kind="dropdown" />
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

function BarButton({ label, onClick, children }: { label: string; onClick: () => void; children: ReactNode }) {
  return (
    <Hint label={label} side="top">
      <Button variant="ghost" size="icon-sm" aria-label={label} onClick={onClick} className="[&_svg]:size-4">
        {children}
      </Button>
    </Hint>
  );
}

/** The ⋯ menu and the right-click menu: one list, two hosts. */
function MessageMenuItems({
  message,
  own,
  inThread,
  actions,
  kind,
}: {
  message: MessageView;
  own: boolean;
  inThread?: boolean;
  actions: MessageActions;
  kind: 'dropdown' | 'context';
}) {
  const t = useTranslations('channels.message');
  const resolver = useContext(MentionResolverContext);
  const Item = kind === 'dropdown' ? DropdownMenuItem : ContextMenuItem;
  const Separator = kind === 'dropdown' ? DropdownMenuSeparator : ContextMenuSeparator;
  const copy = (text: string) => void navigator.clipboard?.writeText(text);
  return (
    <>
      {kind === 'context' && !inThread && actions.reply ? (
        <Item onSelect={() => actions.reply?.(message)}>
          <ChatCircleIcon />
          {t('replyInThread')}
        </Item>
      ) : null}
      {actions.markUnread ? (
        <Item onSelect={() => actions.markUnread?.(message)}>
          <EnvelopeSimpleIcon />
          {t('markUnread')}
        </Item>
      ) : null}
      <Item onSelect={() => copy(plainMentions(message.text, resolver.name))}>
        <CopyIcon />
        {t('copyText')}
      </Item>
      <Item onSelect={() => copy(actions.linkOf(message))}>
        <LinkSimpleIcon />
        {t('copyLink')}
      </Item>
      {message.author.kind === 'agent' && message.sessionId && actions.viewActivity ? (
        <Item onSelect={() => actions.viewActivity?.(message.sessionId!)}>
          <PulseIcon />
          {t('viewActivity')}
        </Item>
      ) : null}
      {own && (actions.edit || actions.remove) ? <Separator /> : null}
      {own && actions.edit ? (
        <Item onSelect={() => actions.edit?.(message)}>
          <PencilSimpleIcon />
          {t('edit')}
        </Item>
      ) : null}
      {own && actions.remove ? (
        <Item variant="destructive" onSelect={() => actions.remove?.(message)}>
          <TrashIcon />
          {t('delete')}
        </Item>
      ) : null}
    </>
  );
}

/** The emoji picker in a popover; picking closes it. */
export function ReactionPicker({
  open,
  onOpenChange,
  onPick,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onPick: (emoji: string) => void;
  children: ReactNode;
}) {
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>{children}</PopoverTrigger>
      <PopoverContent align="end" className="w-auto p-0">
        <EmojiPicker
          onEmojiSelect={({ emoji }) => {
            onPick(emoji);
            onOpenChange(false);
          }}
        />
      </PopoverContent>
    </Popover>
  );
}

/* ── Reactions ─────────────────────────────────────────────────────────── */

function ReactionPills({ message, actions }: { message: MessageView; actions: MessageActions }) {
  const t = useTranslations('channels.message');
  const [pickerOpen, setPickerOpen] = useState(false);
  return (
    <div className="mt-1 flex flex-wrap items-center gap-1" data-slot="message-reactions">
      {message.reactions.map((reaction) => (
        <ReactionPill key={reaction.emoji} reaction={reaction} onToggle={() => actions.react(message, reaction.emoji, !reaction.mine)} you={t('you')} />
      ))}
      <ReactionPicker open={pickerOpen} onOpenChange={setPickerOpen} onPick={(emoji) => actions.react(message, emoji, true)}>
        <button
          type="button"
          aria-label={t('addReaction')}
          className={cn(
            'text-muted-foreground hover:text-foreground hover:bg-hover flex h-6 items-center rounded-full border border-transparent px-1.5 transition-colors duration-fast',
            pickerOpen ? 'opacity-100' : 'opacity-0 group-hover/message:opacity-100 focus-visible:opacity-100',
          )}
        >
          <SmileyIcon className="size-4" />
        </button>
      </ReactionPicker>
    </div>
  );
}

function ReactionPill({ reaction, onToggle, you }: { reaction: ReactionView; onToggle: () => void; you: string }) {
  const t = useTranslations('channels.message');
  const names = reactorNames(reaction, you);
  const label = reaction.mine
    ? t('reactedYou', { names: names.join(', '), emoji: reaction.emoji })
    : t('reacted', { names: names.join(', '), emoji: reaction.emoji });
  return (
    <Hint label={label} side="top">
      <button
        type="button"
        aria-pressed={reaction.mine}
        aria-label={label}
        onClick={onToggle}
        className={cn(
          'flex h-6 items-center gap-1 rounded-full border px-2 text-xs tabular-nums transition-colors duration-fast',
          reaction.mine
            ? 'border-kortix-blue/40 bg-kortix-blue/10 text-foreground hover:bg-kortix-blue/15'
            : 'bg-muted/60 text-muted-foreground hover:bg-hover border-transparent',
        )}
      >
        <span className="text-sm leading-none">{reaction.emoji}</span>
        {reaction.count > 1 ? <span>{reaction.count}</span> : null}
      </button>
    </Hint>
  );
}

/* ── Thread summary and agent runs ─────────────────────────────────────── */

/**
 * Under a parent: up to 3 reply authors, "N replies", a dot when replies are
 * unread, and typing dots with the agent's face while an agent works there.
 * On hover the quiet text reads "View thread".
 */
function ReplySummary({ message, unread, runs, onOpen }: { message: MessageView; unread: boolean; runs: readonly AgentRunView[]; onOpen?: () => void }) {
  const t = useTranslations('channels.message');
  const working = runs.filter(isActiveRun);
  const workingLabel =
    working.length === 1 ? t('agentWorking', { name: working[0]!.agentLabel }) : working.length > 1 ? t('agentsWorking', { count: working.length }) : null;
  return (
    <button
      type="button"
      onClick={onOpen}
      aria-label={[t('viewThread'), message.replyCount > 0 ? t('replies', { count: message.replyCount }) : null, unread ? t('unreadReplies') : null, workingLabel]
        .filter(Boolean)
        .join('. ')}
      className="group/replies hover:bg-card hover:border-border -ml-1 mt-1 flex h-7 max-w-full items-center gap-2 rounded-md border border-transparent px-1 text-xs transition-colors duration-fast"
    >
      {message.replyParticipants.length > 0 ? <AuthorStack authors={message.replyParticipants} size="xs" /> : null}
      {message.replyCount > 0 ? <span className="text-kortix-blue font-medium">{t('replies', { count: message.replyCount })}</span> : null}
      {unread ? <span aria-hidden className="bg-kortix-blue size-1.5 rounded-full" /> : null}
      {working.length > 0 ? (
        <span className="text-muted-foreground flex items-center gap-1.5">
          <AuthorStack authors={working.map((run) => ({ kind: 'agent' as const, id: run.agentName, name: run.agentLabel }))} max={2} size="xs" />
          <TypingDots />
          <span className="truncate">{workingLabel}</span>
        </span>
      ) : null}
      {message.replyCount > 0 && working.length === 0 ? (
        <span className="text-muted-foreground hidden group-hover/replies:inline">{t('viewThread')}</span>
      ) : null}
    </button>
  );
}

/** A failed agent run stays on the message that asked for it until someone retries. */
function RunFailure({ run, actions }: { run: AgentRunView; actions: MessageActions }) {
  const t = useTranslations('channels.agentRun');
  return (
    <div role="status" className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
      <WarningCircleIcon className="text-kortix-red size-4 shrink-0" />
      <span className="text-foreground">{t('failed', { name: run.agentLabel })}</span>
      {run.error ? <span className="text-muted-foreground min-w-0 truncate">{run.error}</span> : null}
      {actions.retryRun ? (
        <Button variant="outline" size="xs" onClick={() => actions.retryRun?.(run)}>
          <ArrowClockwiseIcon />
          {t('retry')}
        </Button>
      ) : null}
      {run.sessionId && actions.viewActivity ? (
        <Button variant="ghost" size="xs" onClick={() => actions.viewActivity?.(run.sessionId!)}>
          {t('viewActivity')}
        </Button>
      ) : null}
    </div>
  );
}

export { ReplySummary };
