'use client';

/**
 * "Why didn't this need you?" on a change's Dismiss: four optional reason
 * chips and an optional note. Enter dismisses at once, with no reason when
 * none is picked: the question never stands between a person and Dismiss.
 * The reason is stored with the close (`closeChangeRequest` input) and feeds
 * the rule suggestions.
 */

import { useState } from 'react';
import type { ChangeRequestDismissInput } from '@kortix/sdk';
import { useTranslations } from '../../i18n';
import { Button } from '../../primitives/button';
import { Input } from '../../primitives/input';
import { Popover, PopoverAnchor, PopoverContent } from '../../primitives/popover';
import { KeyCap } from './review-composer';
import { DISMISS_REASONS, type DismissReason } from './review-v2';

export interface DismissReasonPopoverProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onDismiss: (input: ChangeRequestDismissInput) => void;
  /** The element the popover opens from (the pane's ⋯ button). */
  children: React.ReactNode;
}

export function DismissReasonPopover({ open, onOpenChange, onDismiss, children }: DismissReasonPopoverProps) {
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverAnchor asChild>{children}</PopoverAnchor>
      <PopoverContent align="end" className="w-80 p-3">
        {open ? <DismissReasonForm onDismiss={onDismiss} /> : null}
      </PopoverContent>
    </Popover>
  );
}

/** The popover's body, apart so a test renders it without a floating layer. */
export function DismissReasonForm({ onDismiss }: { onDismiss: (input: ChangeRequestDismissInput) => void }) {
  const t = useTranslations('hardcodedUi.reviewV2.dismiss');
  const [reason, setReason] = useState<DismissReason | null>(null);
  const [note, setNote] = useState('');
  const submit = () => {
    const trimmed = note.trim().slice(0, 500);
    onDismiss({ ...(reason ? { reason } : {}), ...(trimmed ? { note: trimmed } : {}) });
  };
  return (
    <div
      data-testid="dismiss-reasons"
      className="space-y-3"
      onKeyDown={(e) => {
        if (e.key === 'Escape') e.preventDefault();
        if (e.key !== 'Enter' || e.nativeEvent.isComposing) return;
        // Enter on a chip toggles that chip; anywhere else it dismisses.
        if (e.target instanceof HTMLElement && e.target.closest('button')) return;
        e.preventDefault();
        submit();
      }}
    >
      <p className="text-foreground text-sm font-medium">{t('title')}</p>
      <div role="group" aria-label={t('title')} className="flex flex-wrap gap-1.5">
        {DISMISS_REASONS.map((value) => (
          <Button
            key={value}
            type="button"
            size="xs"
            variant={reason === value ? 'default' : 'secondary'}
            aria-pressed={reason === value}
            data-reason={value}
            onClick={() => setReason((current) => (current === value ? null : value))}
          >
            {t(`reason.${value}`)}
          </Button>
        ))}
      </div>
      <Input
        autoFocus
        value={note}
        maxLength={500}
        onChange={(e) => setNote(e.target.value)}
        placeholder={t('note')}
        aria-label={t('note')}
        className="h-8 text-sm"
      />
      <div className="flex items-center justify-between gap-2">
        <span className="text-muted-foreground flex items-center gap-1.5 text-xs">
          <KeyCap>↵</KeyCap>
          {reason ? t('enterWithReason') : t('enterWithoutReason')}
        </span>
        <Button type="button" size="sm" variant="secondary" data-testid="dismiss-confirm" onClick={submit}>
          {t('confirm')}
        </Button>
      </div>
    </div>
  );
}
