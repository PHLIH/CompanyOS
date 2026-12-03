'use client';

/**
 * When: any event of the workspace event log (`type: log`, kortix.yaml
 * `on: { event, subject?, source? }`). The type field suggests the types the
 * workspace has seen, with their counts; the subject and source narrow it.
 * Under the fields, the last matching events show what the trigger would have
 * reacted to, so a glob is checked against real data before Create.
 */

import type { WorkspaceEvent } from '@kortix/sdk';
import { useWorkspaceEvents, useWorkspaceEventTypes } from '@kortix/sdk/react';
import { type ReactNode, useMemo } from 'react';

import { useDebounce } from '../../../hooks/use-debounce';
import { useLocale, useTranslations } from '../../../i18n';
import { relativeTime } from '../../../internal/lib/relative-time';
import { Input } from '../../../primitives/input';
import { Label } from '../../../primitives/label';
import { Skeleton } from '../../../primitives/skeleton';
import { InlineError, type PatchDraft } from './composer-parts';
import { type ComposerDraft, globMatches, logProblem, logTypeGlobs } from './trigger-composer-logic';

const TYPE_ERROR_ID = 'trigger-log-types-error';
/** Matching events the preview shows. */
const PREVIEW_LIMIT = 5;
/** Events read to find matches for a subject glob, which the list API cannot filter. */
const GLOB_PAGE = 100;
/** Suggested types under the field. */
const SUGGESTIONS = 8;

/**
 * The last matching events for the draft's globs, read once the person stops
 * typing. Idle while the globs are empty or invalid. The composer reads it
 * for the preview and for the instruction's variables (same cache entry).
 */
export function useLogPreview(projectId: string, draft: ComposerDraft) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const fields = useMemo(
    () => ({ logTypes: draft.logTypes, logSubject: draft.logSubject, logSource: draft.logSource }),
    [draft.logTypes, draft.logSubject, draft.logSource],
  );
  const { debouncedValue } = useDebounce(fields, 300);
  const valid = draft.kind === 'log' && logProblem(debouncedValue, tI18nComplete) === null;
  // The list API reads one exact subject; a trigger's subject is a glob. A glob is matched
  // here, over a wider page, the way the trigger matches it.
  const subject = debouncedValue.logSubject.trim();
  const subjectGlob = subject.includes('*');
  const query = useWorkspaceEvents(
    projectId,
    {
      types: logTypeGlobs(debouncedValue),
      subject: subject && !subjectGlob ? subject : null,
      sources: debouncedValue.logSource.trim() ? [debouncedValue.logSource.trim()] : undefined,
    },
    { limit: subjectGlob ? GLOB_PAGE : PREVIEW_LIMIT, enabled: valid },
  );
  const events: WorkspaceEvent[] = (query.data?.pages[0]?.events ?? [])
    .filter((event) => !subjectGlob || (event.subject !== null && globMatches(subject, event.subject)))
    .slice(0, PREVIEW_LIMIT);
  return { events, valid, isLoading: valid && query.isLoading, isError: query.isError };
}

export type LogPreview = ReturnType<typeof useLogPreview>;

/** The seen types that fit what is typed in the last comma-separated part. */
function suggestions(
  seen: readonly { type: string; count: number }[],
  typed: string,
): { type: string; count: number }[] {
  const parts = typed.split(',');
  const last = (parts[parts.length - 1] ?? '').trim();
  const chosen = new Set(parts.slice(0, -1).map((part) => part.trim()));
  return seen
    .filter((entry) => !chosen.has(entry.type) && entry.type !== last)
    .filter((entry) => !last || (last.includes('*') ? globMatches(last, entry.type) : entry.type.startsWith(last)))
    .slice(0, SUGGESTIONS);
}

/** The field with `type` in place of the part being typed. */
function withSuggestion(typed: string, type: string): string {
  const parts = typed.split(',').map((part) => part.trim());
  parts[parts.length - 1] = type;
  return parts.filter(Boolean).join(', ');
}

export function WhenLog({
  projectId,
  draft,
  patch,
  preview,
  error,
}: {
  projectId: string;
  draft: ComposerDraft;
  patch: PatchDraft;
  preview: LogPreview;
  error?: string;
}) {
  const t = useTranslations('triggerComposer');
  const locale = useLocale();
  const types = useWorkspaceEventTypes(projectId);
  const offered = suggestions(types.data ?? [], draft.logTypes);
  const code = (chunks: ReactNode) => (
    <code className="bg-muted text-foreground rounded-sm px-1 py-0.5 font-mono text-xs">{chunks}</code>
  );

  return (
    <div className="space-y-4">
      <div className="space-y-1.5">
        <Label htmlFor="trigger-log-types" className="text-xs">
          {t('logTypeLabel')}
        </Label>
        <Input
          id="trigger-log-types"
          value={draft.logTypes}
          onChange={(e) => patch({ logTypes: e.target.value })}
          placeholder={t('logTypePlaceholder')}
          maxLength={2048}
          autoComplete="off"
          spellCheck={false}
          className="font-mono text-sm"
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? TYPE_ERROR_ID : undefined}
        />
        <InlineError id={TYPE_ERROR_ID} message={error} />
        {offered.length > 0 ? (
          <ul aria-label={t('logSeenLabel')} className="flex flex-wrap gap-1">
            {offered.map((entry) => (
              <li key={entry.type}>
                <button
                  type="button"
                  onClick={() => patch({ logTypes: withSuggestion(draft.logTypes, entry.type) })}
                  className="bg-muted text-muted-foreground hover:text-foreground hover:bg-accent duration-fast flex cursor-pointer items-center gap-1.5 rounded-sm px-1.5 py-0.5 text-xs transition-colors"
                >
                  <span className="font-mono">{entry.type}</span>
                  <span className="tabular-nums">{entry.count}</span>
                </button>
              </li>
            ))}
          </ul>
        ) : null}
        <p className="text-muted-foreground text-xs leading-relaxed text-pretty">{t.rich('logTypeHelp', { code })}</p>
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1.5">
          <Label htmlFor="trigger-log-subject" className="text-xs">
            {t('logSubjectLabel')}
          </Label>
          <Input
            id="trigger-log-subject"
            value={draft.logSubject}
            onChange={(e) => patch({ logSubject: e.target.value })}
            placeholder={t('logSubjectPlaceholder')}
            maxLength={200}
            autoComplete="off"
            spellCheck={false}
            className="font-mono text-sm"
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="trigger-log-source" className="text-xs">
            {t('logSourceLabel')}
          </Label>
          <Input
            id="trigger-log-source"
            value={draft.logSource}
            onChange={(e) => patch({ logSource: e.target.value })}
            placeholder={t('logSourcePlaceholder')}
            maxLength={200}
            autoComplete="off"
            spellCheck={false}
            className="font-mono text-sm"
          />
        </div>
      </div>

      {preview.valid ? (
        <section aria-live="polite" className="space-y-1.5">
          <h4 className="text-muted-foreground text-xs">{t('logPreviewTitle')}</h4>
          {preview.isLoading ? (
            <div className="space-y-1">
              {Array.from({ length: 2 }).map((_, i) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: fixed-length placeholder
                <Skeleton key={i} className="h-6 rounded-sm" />
              ))}
            </div>
          ) : preview.isError ? (
            <p className="text-muted-foreground text-xs">{t('logPreviewError')}</p>
          ) : preview.events.length === 0 ? (
            <p className="text-muted-foreground text-xs">{t('logPreviewEmpty')}</p>
          ) : (
            <ul className="divide-border divide-y">
              {preview.events.map((event) => (
                <li key={event.id} className="flex h-7 items-center gap-3 text-xs">
                  <span className="text-foreground shrink-0 font-mono">{event.type}</span>
                  <span className="text-muted-foreground min-w-0 flex-1 truncate font-mono">{event.subject ?? ''}</span>
                  <time dateTime={event.time} className="text-muted-foreground shrink-0 tabular-nums">
                    {relativeTime(event.time, locale)}
                  </time>
                </li>
              ))}
            </ul>
          )}
        </section>
      ) : null}
    </div>
  );
}
