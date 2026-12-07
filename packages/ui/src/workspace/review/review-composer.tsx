'use client';

/**
 * The pane's reply box, docked under a change, in the shape of the session
 * composer. It sends one prompt to the change's origin session
 * (`replyToChangeRequest`): Ask (a question, nothing recorded) or Ask for
 * changes (recorded on the change). Enter sends in the mode last picked; the
 * two text actions pick the mode and send.
 *
 * Optimistic: the box empties and "Sent to the session · Open session" shows
 * on the click frame. A refused send puts the text back (unless the person
 * typed something new meanwhile) and the host names the failure in a toast.
 * The agent's answer stays in the session (Jay, 2026-12-02).
 */

import { useEffect, useId, useRef, useState } from 'react';
import type { ChangeRequestReplyMode } from '@kortix/sdk';
import { useTranslations } from '../../i18n';
import { Button } from '../../primitives/button';
import { Kbd } from '../../primitives/kbd';
import { cn } from '../../internal/lib/utils';

/**
 * A key cap after a text action: the key that does the same from the pane.
 * The key is drawn from `data-key` (CSS content), so it is not part of the
 * control's name: the control says its key in `aria-keyshortcuts`.
 */
export function KeyCap({ children, className }: { children: string | number; className?: string }) {
  return (
    <Kbd
      aria-hidden
      data-key={String(children)}
      className={cn('bg-muted font-normal tabular-nums before:content-[attr(data-key)]', className)}
    />
  );
}

export interface ReviewComposerProps {
  /** The viewer may ask for changes (`project.review.act`). Without it, Ask only. */
  canAskChanges: boolean;
  /**
   * Sends one reply. Called after the box has emptied; resolves when the
   * server accepted it and rejects with the API error.
   */
  onSend: (mode: ChangeRequestReplyMode, text: string) => Promise<unknown>;
  onOpenSession?: () => void;
  /** A key (`a`, `e`) picked a mode: focus the box in it. `seq` makes each press count. */
  request?: { mode: ChangeRequestReplyMode; seq: number } | null;
  /** The last send went through (or is in flight): the line under the box. */
  sent: boolean;
  onTyping: () => void;
}

export function ReviewComposer({ canAskChanges, onSend, onOpenSession, request, sent, onTyping }: ReviewComposerProps) {
  const t = useTranslations('hardcodedUi.reviewV2.composer');
  const [text, setText] = useState('');
  const [mode, setMode] = useState<ChangeRequestReplyMode>('ask');
  const ref = useRef<HTMLTextAreaElement>(null);
  const textRef = useRef(text);
  useEffect(() => {
    textRef.current = text;
  }, [text]);
  const id = useId();

  // A key picked a mode: take it (during render), then focus the box.
  const [requestSeen, setRequestSeen] = useState(request?.seq ?? null);
  if (request && request.seq !== requestSeen) {
    setRequestSeen(request.seq);
    setMode(request.mode === 'changes' && !canAskChanges ? 'ask' : request.mode);
  }
  useEffect(() => {
    if (request) ref.current?.focus();
  }, [request]);

  // The box grows with its text, up to about eight lines.
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 192)}px`;
  }, [text]);

  const send = (as: ChangeRequestReplyMode) => {
    const body = text.trim();
    setMode(as);
    if (!body) {
      ref.current?.focus();
      return;
    }
    setText('');
    textRef.current = '';
    void onSend(as, body).catch(() => {
      // Put the words back for a retry, unless new ones replaced them.
      if (!textRef.current.trim()) setText(body);
      ref.current?.focus();
    });
  };

  const action = (as: ChangeRequestReplyMode, label: string, key: string) => (
    <Button
      type="button"
      variant="ghost"
      size="xs"
      data-testid={`composer-${as}`}
      aria-pressed={mode === as}
      aria-keyshortcuts={key}
      onClick={() => send(as)}
      className={mode === as ? 'text-foreground' : 'text-muted-foreground'}
    >
      {label}
      <KeyCap>{key}</KeyCap>
    </Button>
  );

  return (
    <div data-pane-part="composer" className="space-y-1.5">
      <div className="bg-background focus-within:border-ring duration-fast rounded-xl border transition-[border-color]">
        <textarea
          ref={ref}
          id={id}
          value={text}
          rows={1}
          aria-label={t('label')}
          placeholder={t('placeholder')}
          onChange={(e) => {
            setText(e.target.value);
            onTyping();
          }}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              // Leaves the box; the next Esc closes the pane.
              e.preventDefault();
              e.currentTarget.blur();
              return;
            }
            if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing) return;
            e.preventDefault();
            send(mode);
          }}
          className="placeholder:text-muted-foreground block max-h-48 min-h-11 w-full resize-none bg-transparent px-3 pt-3 pb-1 text-sm outline-none"
        />
        <div className="flex items-center justify-end gap-1 px-1.5 pb-1.5">
          {action('ask', t('ask'), 'A')}
          {canAskChanges ? action('changes', t('changes'), 'E') : null}
        </div>
      </div>
      {/* Reserved height: the line appears without moving the box. */}
      <p
        data-testid="composer-sent"
        aria-live="polite"
        data-sent={sent || undefined}
        className={cn(
          'text-muted-foreground flex h-5 items-center gap-1.5 px-1 text-xs',
          'duration-fast transition-opacity motion-reduce:transition-none',
          sent ? 'opacity-100' : 'pointer-events-none opacity-0',
        )}
      >
        {sent ? (
          <>
            <span>{t('sent')}</span>
            {onOpenSession ? (
              <>
                <span aria-hidden>·</span>
                <button
                  type="button"
                  data-testid="composer-open-session"
                  onClick={onOpenSession}
                  className="hover:text-foreground focus-visible:ring-ring duration-fast rounded-sm underline-offset-2 transition-colors hover:underline focus-visible:ring-2 focus-visible:outline-none"
                >
                  {t('openSession')}
                </button>
              </>
            ) : null}
          </>
        ) : null}
      </p>
    </div>
  );
}
