'use client';

import { ArrowDownIcon, ArrowUpIcon, ChatCircleIcon } from '@phosphor-icons/react';
import { Fragment, type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

import { useTranslations } from '../../i18n';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import { EmptyArt } from '../../primitives/empty-art';
import { EmptyState } from '../../primitives/empty-state';
import { ErrorState } from '../../primitives/error-state';
import Loading from '../../primitives/loading';
import { Skeleton } from '../../primitives/skeleton';
import { type MessageActions, MessageRow } from './message-row';
import { dayLabel } from './model/time-format';
import { buildTimeline } from './model/timeline';
import type { AgentRunView, MessageView } from './model/types';

/** Within this distance of the bottom the list follows new messages (Buzz: 80 px). */
const FOLLOW_PX = 80;
/** Older messages load when the reader is this close to the top. */
const PREFETCH_PX = 600;
/** A message is read after it is fully visible this long (Buzz: 300 ms). */
export const READ_DWELL_MS = 300;
/** A jumped-to message keeps its wash this long. */
const HIGHLIGHT_MS = 2_200;

export interface MessageListProps {
  /** Sorted by seq, oldest first. */
  messages: readonly MessageView[];
  viewerId: string | null;
  locale: string;
  actions: MessageActions;
  /** The read position when the viewer opened the conversation: places the "New" line once. */
  newAfterSeq: number | null;
  isLoading: boolean;
  error: unknown;
  onRetry: () => void;
  hasOlder: boolean;
  loadingOlder: boolean;
  onLoadOlder: () => void;
  /** The thread open beside the list. */
  selectedId?: string | null;
  editingId?: string | null;
  /** Agent runs per message that started them. */
  runsByMessage?: ReadonlyMap<string, readonly AgentRunView[]>;
  /** Thread roots with replies the viewer has not read. */
  unreadThreads?: ReadonlySet<string>;
  /** A message became read (fully visible for 300 ms). */
  onRead?: (seq: number) => void;
  /** Drawn above the first message once the history is complete. */
  intro?: ReactNode;
  /** Drawn under the last message: an agent's working line. */
  footer?: ReactNode;
  inThread?: boolean;
  /** Scroll to and wash this message once it is loaded. */
  focusId?: string | null;
  className?: string;
}

export function MessageList(props: MessageListProps) {
  const { messages, viewerId, locale, actions, newAfterSeq, isLoading, error, hasOlder, loadingOlder, onLoadOlder, onRead, inThread } = props;
  const t = useTranslations('channels.list');
  const scroller = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  const [awayFromBottom, setAwayFromBottom] = useState(false);
  const [arrived, setArrived] = useState(0);
  const [newLineAbove, setNewLineAbove] = useState(false);
  const [topPillDismissed, setTopPillDismissed] = useState(false);
  const [highlighted, setHighlighted] = useState<string | null>(null);
  const now = useNow();

  const items = useMemo(() => buildTimeline(messages, { newAfterSeq, viewerId }), [messages, newAfterSeq, viewerId]);
  const unreadAtEntry = useMemo(
    () => (newAfterSeq === null ? 0 : messages.filter((m) => m.seq > newAfterSeq && !(m.author.kind === 'person' && m.author.id === viewerId)).length),
    // Counted when the line is placed; later arrivals count on the bottom pill instead.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [newAfterSeq, messages.length > 0],
  );

  const scrollToBottom = useCallback((smooth = false) => {
    const node = scroller.current;
    if (!node) return;
    node.scrollTo({ top: node.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
    atBottom.current = true;
    setAwayFromBottom(false);
    setArrived(0);
    setTopPillDismissed(true);
  }, []);

  // First paint with messages: the "New" line in view, else the newest message.
  const placed = useRef(false);
  useLayoutEffect(() => {
    if (placed.current || messages.length === 0) return;
    placed.current = true;
    const node = scroller.current;
    const line = node?.querySelector<HTMLElement>('[data-new-line]');
    if (node && line) {
      node.scrollTop = Math.max(0, line.offsetTop - node.clientHeight / 3);
      atBottom.current = node.scrollHeight - node.scrollTop - node.clientHeight <= FOLLOW_PX;
      setAwayFromBottom(!atBottom.current);
    } else if (node) {
      node.scrollTop = node.scrollHeight;
    }
  }, [messages.length]);

  // Older messages prepended: keep the reader's place. Newer appended: follow when at the bottom.
  const firstId = messages[0]?.id;
  const lastId = messages[messages.length - 1]?.id;
  const prev = useRef<{ firstId?: string; lastId?: string; height: number; top: number; count: number }>({ height: 0, top: 0, count: 0 });
  useLayoutEffect(() => {
    const node = scroller.current;
    if (!node) return;
    const before = prev.current;
    if (before.firstId && firstId !== before.firstId && lastId === before.lastId) {
      node.scrollTop = before.top + (node.scrollHeight - before.height);
    } else if (before.lastId && lastId !== before.lastId) {
      const last = messages[messages.length - 1];
      const own = last?.author.kind === 'person' && last.author.id === viewerId;
      if (atBottom.current || own) {
        node.scrollTop = node.scrollHeight;
        atBottom.current = true;
      } else {
        const added = messages.length - before.count;
        if (added > 0) setArrived((count) => count + added);
      }
    }
    prev.current = { firstId, lastId, height: node.scrollHeight, top: node.scrollTop, count: messages.length };
  }, [firstId, lastId, messages, viewerId]);

  // A row that grows (an image, a reaction) keeps the list pinned to the bottom while following.
  useEffect(() => {
    const node = scroller.current;
    const content = node?.firstElementChild;
    if (!node || !content || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      if (atBottom.current) node.scrollTop = node.scrollHeight;
      prev.current.height = node.scrollHeight;
    });
    observer.observe(content);
    return () => observer.disconnect();
  }, []);

  const onScroll = useCallback(() => {
    const node = scroller.current;
    if (!node) return;
    const distance = node.scrollHeight - node.scrollTop - node.clientHeight;
    atBottom.current = distance <= FOLLOW_PX;
    prev.current.top = node.scrollTop;
    setAwayFromBottom(!atBottom.current);
    if (atBottom.current) {
      setArrived(0);
      setTopPillDismissed(true);
    }
    const line = node.querySelector<HTMLElement>('[data-new-line]');
    setNewLineAbove(!!line && line.offsetTop < node.scrollTop);
    if (hasOlder && !loadingOlder && node.scrollTop < PREFETCH_PX) onLoadOlder();
  }, [hasOlder, loadingOlder, onLoadOlder]);

  // Read: a row fully visible for 300 ms while the page is visible and focused.
  useReadDwell(scroller, onRead, messages.length);

  // A message to jump to: scroll it to the middle and wash it.
  const { focusId } = props;
  useEffect(() => {
    if (!focusId) return;
    const node = scroller.current?.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(focusId)}"]`);
    if (!node) return;
    node.scrollIntoView({ block: 'center' });
    setHighlighted(focusId);
    const timer = setTimeout(() => setHighlighted(null), HIGHLIGHT_MS);
    return () => clearTimeout(timer);
  }, [focusId, messages.length]);

  const jumpToNewLine = () => {
    const node = scroller.current;
    const line = node?.querySelector<HTMLElement>('[data-new-line]');
    if (node && line) node.scrollTo({ top: Math.max(0, line.offsetTop - 16) });
    setTopPillDismissed(true);
  };

  let body: ReactNode;
  if (isLoading && messages.length === 0) {
    body = <ListSkeleton label={t('loading')} />;
  } else if (error && messages.length === 0) {
    body = (
      <div className="flex flex-1 items-center justify-center px-5 py-10">
        <ErrorState
          size="sm"
          title={t('loadError')}
          action={
            <Button variant="outline" size="sm" onClick={props.onRetry}>
              {t('retry')}
            </Button>
          }
        />
      </div>
    );
  } else {
    body = (
      <>
        {hasOlder ? (
          <div className="flex h-10 items-center justify-center">
            {loadingOlder ? (
              <Loading className="size-4" />
            ) : (
              <Button variant="ghost" size="xs" onClick={onLoadOlder}>
                {t('loadOlder')}
              </Button>
            )}
          </div>
        ) : (
          props.intro
        )}
        {messages.length === 0 && !props.intro ? (
          <div className="flex flex-1 items-center justify-center px-5 py-10">
            <EmptyState size="sm" media={<EmptyArt icon={ChatCircleIcon} />} title={t('emptyTitle')} description={t('emptyHint')} />
          </div>
        ) : null}
        <ol aria-label={t('messages')} className="flex flex-col pb-2">
          {items.map((item) => (
            <Fragment key={item.key}>
              {item.kind === 'day' ? (
                <li role="separator" className="sticky top-0 z-[5] flex items-center gap-3 px-5 py-2" aria-label={dayLabel(item.date, now, locale, { today: t('today'), yesterday: t('yesterday') })}>
                  <span aria-hidden className="bg-border h-px flex-1" />
                  <span className="bg-background text-muted-foreground rounded-full border px-2.5 py-0.5 text-xs">
                    {dayLabel(item.date, now, locale, { today: t('today'), yesterday: t('yesterday') })}
                  </span>
                  <span aria-hidden className="bg-border h-px flex-1" />
                </li>
              ) : item.kind === 'new' ? (
                <li data-new-line="" role="separator" aria-label={t('newMessages')} className="flex items-center gap-3 px-5 py-1">
                  <span aria-hidden className="bg-kortix-blue/50 h-px flex-1" />
                  <span className="text-kortix-blue text-xs font-medium">{t('new')}</span>
                </li>
              ) : (
                <li>
                  <MessageRow
                    message={item.message}
                    continued={item.continued}
                    viewerId={viewerId}
                    locale={locale}
                    actions={actions}
                    inThread={inThread}
                    selected={props.selectedId === item.message.id}
                    editing={props.editingId === item.message.id}
                    unreadReplies={props.unreadThreads?.has(item.message.id)}
                    runs={props.runsByMessage?.get(item.message.id)}
                    highlighted={highlighted === item.message.id}
                  />
                </li>
              )}
            </Fragment>
          ))}
        </ol>
        {props.footer}
      </>
    );
  }

  const showTopPill = newLineAbove && !topPillDismissed && unreadAtEntry > 0;
  return (
    <div className={cn('relative flex min-h-0 flex-1 flex-col', props.className)}>
      <div ref={scroller} onScroll={onScroll} className="min-h-0 flex-1 overflow-y-auto overscroll-contain" data-message-scroller="">
        <div className="flex min-h-full flex-col justify-end">{body}</div>
      </div>
      {showTopPill ? (
        <div className="pointer-events-none absolute inset-x-0 top-2 flex justify-center">
          <Button variant="outline" size="xs" className="bg-popover pointer-events-auto rounded-full shadow-xs" onClick={jumpToNewLine}>
            <ArrowUpIcon />
            {t('newCountUp', { count: unreadAtEntry })}
          </Button>
        </div>
      ) : null}
      {awayFromBottom ? (
        <div className="pointer-events-none absolute inset-x-0 bottom-2 flex justify-center">
          <Button variant="outline" size="xs" className="bg-popover pointer-events-auto rounded-full shadow-xs" onClick={() => scrollToBottom(true)}>
            <ArrowDownIcon />
            {arrived > 0 ? t('newCount', { count: arrived }) : t('jumpToLatest')}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

/** Three rows in the loaded shape: avatar, name, two text bars. Quiet for the first second. */
function ListSkeleton({ label }: { label: string }) {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setShown(true), 1_000);
    return () => clearTimeout(timer);
  }, []);
  return (
    <div role="status" aria-label={label} className="flex flex-col gap-4 px-5 py-4">
      {shown
        ? [0, 1, 2].map((row) => (
            <div key={row} className="flex gap-2.5">
              <Skeleton className="size-9 rounded-full" />
              <div className="flex flex-1 flex-col gap-1.5 pt-0.5">
                <Skeleton className="h-3 w-28" />
                <Skeleton className={cn('h-3', row === 1 ? 'w-2/3' : 'w-1/2')} />
              </div>
            </div>
          ))
        : null}
    </div>
  );
}

/** The current minute, so "Today" turns into "Yesterday" at midnight on an open page. */
function useNow(): Date {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), 60_000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

/**
 * Reports the highest seq that stayed fully visible for 300 ms while the
 * window is visible and focused. Opening a conversation does not read it:
 * only looking at a message does.
 */
function useReadDwell(scroller: React.RefObject<HTMLDivElement | null>, onRead: ((seq: number) => void) | undefined, count: number) {
  const onReadRef = useRef(onRead);
  onReadRef.current = onRead;
  useEffect(() => {
    const root = scroller.current;
    if (!root || !onReadRef.current || typeof IntersectionObserver === 'undefined') return;
    const timers = new Map<Element, ReturnType<typeof setTimeout>>();
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const existing = timers.get(entry.target);
          if (entry.intersectionRatio >= 0.98) {
            if (existing) continue;
            timers.set(
              entry.target,
              setTimeout(() => {
                timers.delete(entry.target);
                if (document.visibilityState !== 'visible' || !document.hasFocus()) return;
                const seq = Number((entry.target as HTMLElement).dataset.messageSeq);
                if (Number.isFinite(seq) && seq < Number.MAX_SAFE_INTEGER) onReadRef.current?.(seq);
              }, READ_DWELL_MS),
            );
          } else if (existing) {
            clearTimeout(existing);
            timers.delete(entry.target);
          }
        }
      },
      { root, threshold: [0, 0.98] },
    );
    for (const row of root.querySelectorAll('[data-message-seq]')) observer.observe(row);
    // The window regaining focus re-checks what is on screen.
    const onFocus = () => {
      for (const row of root.querySelectorAll('[data-message-seq]')) {
        observer.unobserve(row);
        observer.observe(row);
      }
    };
    window.addEventListener('focus', onFocus);
    return () => {
      window.removeEventListener('focus', onFocus);
      observer.disconnect();
      for (const timer of timers.values()) clearTimeout(timer);
    };
  }, [scroller, count]);
}
