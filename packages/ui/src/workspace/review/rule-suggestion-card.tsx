'use client';

/**
 * The rule Kortix offers after a person dismissed three similar changes as
 * "The agent could have merged it": one inline card at the top of the list,
 * "Turn on" (saves a personal rule) or "Not now". Nothing turns on by itself.
 */

import { useState } from 'react';
import type { ReviewRuleSuggestion } from '@kortix/sdk';
import { useLocale, useTranslations } from '../../i18n';
import { Button } from '../../primitives/button';
import Loading from '../../primitives/loading';
import { formatFileKinds, formatFolder } from './review-v2';

export interface RuleSuggestionCardProps {
  suggestion: ReviewRuleSuggestion;
  onTurnOn: () => Promise<unknown> | void;
  onNotNow: () => void;
}

export function RuleSuggestionCard({ suggestion, onTurnOn, onNotNow }: RuleSuggestionCardProps) {
  const t = useTranslations('hardcodedUi.reviewV2.suggestion');
  const locale = useLocale();
  const [busy, setBusy] = useState(false);
  return (
    <div data-testid="rule-suggestion" className="mx-1 mb-2 rounded-lg border px-3 py-2.5">
      <p className="text-foreground text-sm text-pretty">
        {t('text', {
          kinds: formatFileKinds(suggestion.file_kinds, locale),
          folder: formatFolder(suggestion.path_prefix),
        })}
      </p>
      <div className="mt-2 flex items-center gap-1.5">
        <Button
          size="xs"
          variant="secondary"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            try {
              await onTurnOn();
            } finally {
              setBusy(false);
            }
          }}
        >
          {busy ? <Loading className="size-3.5 shrink-0" /> : null}
          {t('turnOn')}
        </Button>
        <Button size="xs" variant="ghost" className="text-muted-foreground" disabled={busy} onClick={onNotNow}>
          {t('notNow')}
        </Button>
      </div>
    </div>
  );
}
