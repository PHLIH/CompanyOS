'use client';

/**
 * The pane's reply box, docked under a change: one bordered card in the shape
 * of the session composer. It sends one prompt to the change's origin session
 * (`replyToChangeRequest`): Ask (a question, nothing recorded) or Ask for
 * changes (recorded on the change, like the old form). Enter sends in the
 * mode last picked; the two text actions pick the mode and send. After a send
 * the pane shows one muted line, "Sent to the session · Open session". The
 * agent's answer stays in the session (Jay, 2026-12-02).
 */

import { useEffect, useId, useRef, useState } from 'react';
import type { ChangeRequestReplyMode } from '@kortix/sdk';
import { useTranslations } from '../../i18n';
import { Button } from '../../primitives/button';
import { Kbd } from '../../primitives/kbd';
import Loading from '../../primitives/loading';
import { cn } from '../../internal/lib/utils';

/** A small key cap after a text action: the key that picks it from the pane. */
export function KeyCap({ children, className }: { children: React.ReactNode; className?: string }) {
  return (
    <Kbd className={cn('rounded-sm border text-xs leading-none font-normal', className)}>{children}</Kbd>
  );
}

export interface ReviewComposerProps {
  /** The viewer may ask for changes (`project.review.act`). Without it, Ask only. */
  canAskChanges: boolean;
  /** Sends one reply. Resolves when the server accepted it; rejects with the API error. */
  onSend: (mode: ChangeRequestReplyMode, text: string) => Promise<unknown>;
  onOpenSession?: () => void;
  /** A key (`a`, `e`) picked a mode: focus the box in it. `seq` makes each press count. */
  request?: { mode: ChangeRequestReplyMode; seq: number } | null;
  /** Shown once the last send went through, until the person types again. */
  sent: boolean;
  onTyping: () => void;
}

export function ReviewComposer({ canAskChanges, onSend, onOpenSession, request, sent, onTyping }: ReviewComposerProps) {
  const t = useTranslations('hardcodedUi.reviewV2.composer');
  const [text, setText] = useState('');
  const [mode, setMode] = useState<ChangeRequestReplyMode>('ask');
  const [sending, setSending] = useState<ChangeRequestReplyMode | null>(null);
  const ref = useRef<HTMLTextAreaElement>(null);
  const id = useId();
  const focusBox = () => document.getElementById(id)?.focus();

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

  const send = async (as: ChangeRequestReplyMode) => {
    const body = text.trim();
    setMode(as);
    if (!body) {
      focusBox();
      return;
    }
    if (sending) return;
    setSending(as);
    try {
      await onSend(as, body);
      setText('');
    } catch {
      // The host names the failure in a toast; the text stays for a retry.
    } finally {
      setSending(null);
    }
  };

  const action = (as: ChangeRequestReplyMode, label: string, key: string) => (
    <Button
      type="button"
      variant="ghost"
      size="xs"
      data-testid={`composer-${as}`}
      aria-pressed={mode === as}
      disabled={sending !== null}
      onClick={() => void send(as)}
      className={cn('gap-1.5 px-1.5', mode === as ? 'text-foreground' : 'text-muted-foreground')}
    >
      {sending === as ? <Loading className="size-3.5 shrink-0" /> : null}
      {label}
      <KeyCap>{key}</KeyCap>
    </Button>
  );

  return (
    <div data-pane-part="composer" className="space-y-2">
      {sent ? (
        <p data-testid="composer-sent" className="text-muted-foreground flex items-center gap-1.5 px-1 text-xs">
          <span>{t('sent')}</span>
          {onOpenSession ? (
            <>
              <span aria-hidden>·</span>
              <button
                type="button"
                onClick={onOpenSession}
                className="hover:text-foreground focus-visible:ring-ring duration-fast rounded-sm underline-offset-2 transition-colors hover:underline focus-visible:ring-2 focus-visible:outline-none"
              >
                {t('openSession')}
              </button>
            </>
          ) : null}
        </p>
      ) : null}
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
            if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing) return;
            e.preventDefault();
            void send(mode);
          }}
          className="placeholder:text-muted-foreground block max-h-48 min-h-11 w-full resize-none bg-transparent px-3 pt-3 pb-1 text-sm outline-none"
        />
        <div className="flex items-center justify-end gap-1 px-2 pb-2">
          {action('ask', t('ask'), 'A')}
          {canAskChanges ? action('changes', t('changes'), 'E') : null}
        </div>
      </div>
    </div>
  );
}
