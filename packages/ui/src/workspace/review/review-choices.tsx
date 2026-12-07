'use client';

/**
 * The choices an agent offered with its change (`outcome.options`, at most
 * three): numbered rows with a key cap, the recommended one marked in meta
 * ink. Keys 1 to 3 pick a row while the pane is open. A merge choice runs the
 * real Merge; any other sends the label to the agent as Ask for changes.
 * Choices never run on their own.
 */

import { useTranslations } from '../../i18n';
import Loading from '../../primitives/loading';
import { cn } from '../../internal/lib/utils';
import { KeyCap } from './review-composer';

export interface ReviewChoicesProps {
  choices: { label: string; recommended: boolean }[];
  onChoose: (index: number) => void;
  /** The row whose request is in flight. */
  busyIndex?: number | null;
  disabled?: boolean;
}

export function ReviewChoices({ choices, onChoose, busyIndex = null, disabled = false }: ReviewChoicesProps) {
  const t = useTranslations('hardcodedUi.reviewV2.choices');
  if (choices.length === 0) return null;
  return (
    <section data-pane-part="choices" className="space-y-2">
      <h2 className="text-foreground text-sm font-medium">{t('title')}</h2>
      <ol className="divide-y overflow-hidden rounded-lg border">
        {choices.map((choice, index) => (
          <li key={`${index}-${choice.label}`}>
            <button
              type="button"
              data-testid="review-choice"
              disabled={disabled || busyIndex !== null}
              onClick={() => onChoose(index)}
              className={cn(
                'hover:bg-hover focus-visible:bg-hover duration-fast flex h-10 w-full min-w-0 items-center gap-3 px-3 text-left text-sm transition-colors outline-none',
                'disabled:cursor-default disabled:hover:bg-transparent',
              )}
            >
              {busyIndex === index ? (
                <Loading className="size-4 shrink-0" />
              ) : (
                <KeyCap className="shrink-0">{index + 1}</KeyCap>
              )}
              <span className="text-foreground min-w-0 truncate">{choice.label}</span>
              {choice.recommended ? (
                <span className="text-muted-foreground shrink-0 text-xs">{t('recommended')}</span>
              ) : null}
            </button>
          </li>
        ))}
      </ol>
    </section>
  );
}
