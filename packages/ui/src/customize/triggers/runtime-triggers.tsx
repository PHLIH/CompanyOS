'use client';

/**
 * The runtime half of the Triggers page: triggers stored in the database, not
 * kortix.yaml — loops, and rows an agent or the CLI created with
 * `POST /triggers/runtime`. Each row reads as name, source, target, next run, last
 * run, on/off. The kortix.yaml half above it keeps its own editor; a runtime
 * row only pauses, runs once, or goes.
 *
 * It renders nothing while the project has none, so a project without runtime
 * triggers sees the page it saw before.
 */
import type { UnifiedTrigger } from '@kortix/sdk';
import { useUnifiedTriggers } from '@kortix/sdk/react';
import { PlayIcon, TrashIcon } from '@phosphor-icons/react';
import { useEffect, useRef, useState } from 'react';

import { useLocale, useTranslations } from '../../i18n';
import { relativeTime } from '../../internal/lib/relative-time';
import { Button } from '../../primitives/button';
import { ButtonGroup } from '../../primitives/button-group';
import { ConfirmDialog } from '../../primitives/confirm-dialog';
import { Hint } from '../../primitives/hint';
import { InlineMeta } from '../../primitives/inline-meta';
import { Label } from '../../primitives/label';
import Loading from '../../primitives/loading';
import { Switch } from '../../primitives/switch';
import { errorToast } from '../../primitives/toast';
import { cn } from '../../internal/lib/utils';
import { useUiSearchParams } from '../../providers/ui-provider';
import { readTriggerSheet } from './schedule/trigger-filter';

/** Source labels: the strings the trigger kinds already show, plus the merge. */
const SOURCE_KEY: Record<UnifiedTrigger['source']['type'], string> = {
  schedule: 'textf4830a1dae29',
  webhook: 'text4814f62c108d',
  event: 'textca395c4d19b2',
  app: 'text5441e7146193',
  change_request: 'text5ffd973e20ed',
  // An event of the workspace event log.
  log: 'text4e1f49a9c8ae',
};

/** `true` for a row this page lists: runtime, and (on an agent's page) one that starts that agent. */
export function runtimeRowsFor(triggers: readonly UnifiedTrigger[], agentName: string | null): UnifiedTrigger[] {
  return triggers.filter(
    (a) => a.origin === 'runtime' && (!agentName || (a.target.kind === 'agent' && a.target.agent === agentName)),
  );
}

/** A log trigger's event: "When lead.*", "When lead.* for lead-42". Null for every other source. */
export function logWhenText(source: UnifiedTrigger['source']): string | null {
  if (source.type !== 'log') return null;
  const types = (source.events ?? []).join(', ') || '*';
  return source.subject ? `When ${types} for ${source.subject}` : `When ${types}`;
}

/** A log trigger's globs, and its subject after `for`: "lead.*", "lead.* for lead-42". */
function logGlobText(source: UnifiedTrigger['source']): string {
  const types = (source.events ?? []).join(', ') || '*';
  return source.subject ? `${types} for ${source.subject}` : types;
}

function scheduleText(source: UnifiedTrigger['source']): string | null {
  if (source.type !== 'schedule') return null;
  return source.cron ?? source.every ?? null;
}

/** A one-shot schedule's run time (`source.at`) in the viewer's locale, or null. */
export function oneShotText(source: UnifiedTrigger['source'], locale: string): string | null {
  if (source.type !== 'schedule' || source.cron || source.every || !source.at) return null;
  const at = new Date(source.at);
  if (Number.isNaN(at.getTime())) return null;
  return new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(at);
}

/** Active and paused rows first, then the one-shots that already fired. Stable within each group. */
export function sortRuntimeRows(rows: readonly UnifiedTrigger[]): UnifiedTrigger[] {
  return [...rows.filter((a) => a.state !== 'done'), ...rows.filter((a) => a.state === 'done')];
}

export function RuntimeTriggers({ projectId, agentName = null }: { projectId: string; agentName?: string | null }) {
  const t = useTranslations('hardcodedUi.i18nComplete');
  const locale = useLocale();
  const triggers = useUnifiedTriggers(projectId);
  const [deleteTarget, setDeleteTarget] = useState<UnifiedTrigger | null>(null);
  const rows = sortRuntimeRows(runtimeRowsFor(triggers.data?.triggers ?? [], agentName));
  // `?id=<runtime id>` names one row (a loop's Manage link): mark it and bring it into view once.
  const openId = readTriggerSheet(useUiSearchParams()).slug;
  const openRow = rows.some((a) => a.id === openId) ? openId : null;
  const openRef = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (openRow) openRef.current?.scrollIntoView({ block: 'center' });
  }, [openRow]);
  if (rows.length === 0) return null;

  const onError = (error: unknown) => errorToast((error as Error)?.message ?? String(error));
  const target = (a: UnifiedTrigger) =>
    a.target.kind === 'session'
      ? t('text89919c510d89', { value0: a.target.session_name || a.target.session_id.slice(0, 8) })
      : a.target.kind === 'agent'
        ? t('textba6393ea2b12', { value0: a.target.agent })
        : t('textd7846b4e605e', { value0: a.target.app });

  return (
    <section className="space-y-2 pt-4">
      <div className="space-y-0.5">
        <Label>{t.raw('text41bec5c0977c')}</Label>
        <p className="text-muted-foreground text-xs">{t.raw('text8898c02a816e')}</p>
      </div>
      <ul className="space-y-2">
        {rows.map((a) => {
          const busy =
            (triggers.update.isPending && triggers.update.variables?.triggerId === a.id) ||
            (triggers.run.isPending && triggers.run.variables?.triggerId === a.id);
          const done = a.state === 'done';
          const once = oneShotText(a.source, locale);
          // The API runs a fired one-shot again on request (POST …/run has no state gate).
          const runLabel = done ? t.raw('text3e310b75051c') : t.raw('text0991397702fa');
          return (
            <li
              key={a.id}
              ref={a.id === openRow ? openRef : undefined}
              data-trigger-id={a.id}
              aria-current={a.id === openRow ? 'true' : undefined}
              className={cn(
                'flex items-center gap-3 rounded-md border px-4 py-2',
                a.id === openRow ? 'bg-hover' : 'bg-popover',
              )}
            >
              <div className="min-w-0 flex-1 space-y-0.5">
                <p className="text-foreground truncate text-sm font-medium">{a.name ?? a.prompt}</p>
                <InlineMeta>
                  {/* A log trigger names its event, not the word "Event": "When lead.* → Starts sales". */}
                  {logWhenText(a.source) ? (
                    <span className="min-w-0 truncate">
                      {t.raw('textcf9c7aa24a26')} <span className="font-mono">{logGlobText(a.source)}</span> → {target(a)}
                    </span>
                  ) : (
                    <span>{t.raw(SOURCE_KEY[a.source.type])}</span>
                  )}
                  {scheduleText(a.source) ? <span className="font-mono">{scheduleText(a.source)}</span> : null}
                  {once ? <span>{t.raw('textd88f6d8372f4')}</span> : null}
                  {once ? <time dateTime={a.source.at ?? undefined}>{once}</time> : null}
                  {logWhenText(a.source) ? null : <span className="min-w-0 truncate">{target(a)}</span>}
                  {a.state === 'active' && a.next_fire_at ? (
                    <span>
                      {t.raw('textb3c0ab96930c')} {relativeTime(a.next_fire_at, locale)}
                    </span>
                  ) : null}
                  <span>
                    {t.raw('text512a48218ba2')}{' '}
                    {a.last_fired_at ? relativeTime(a.last_fired_at, locale) : t.raw('text6300ef800bb8')}
                  </span>
                </InlineMeta>
                {a.last_error ? <p className="text-destructive truncate text-xs">{a.last_error}</p> : null}
              </div>
              {busy ? <Loading className="size-4 shrink-0" /> : null}
              {done ? (
                // A fired one-shot has nothing to turn on: a label, not a dead switch.
                <span className="text-muted-foreground shrink-0 text-xs">{t.raw('text11a6767d5674')}</span>
              ) : (
                <Switch
                  checked={a.state === 'active'}
                  disabled={busy}
                  aria-label={a.state === 'active' ? t.raw('text858e4ba7a29f') : t.raw('textd640c7421da0')}
                  onCheckedChange={(enabled) =>
                    triggers.update.mutate({ triggerId: a.id, enabled }, { onError })
                  }
                />
              )}
              <ButtonGroup>
                <Hint label={runLabel}>
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label={runLabel}
                    disabled={busy}
                    onClick={() => triggers.run.mutate({ triggerId: a.id }, { onError })}
                  >
                    <PlayIcon className="size-4 shrink-0" />
                  </Button>
                </Hint>
                <Hint label={t.raw('texte2d0a54968ea')}>
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label={t.raw('texte2d0a54968ea')}
                    onClick={() => setDeleteTarget(a)}
                  >
                    <TrashIcon className="size-4 shrink-0" />
                  </Button>
                </Hint>
              </ButtonGroup>
            </li>
          );
        })}
      </ul>
      <ConfirmDialog
        open={!!deleteTarget}
        onOpenChange={(next) => {
          if (!next) setDeleteTarget(null);
        }}
        title={t.raw('text08a462df4350')}
        description={t.raw('textf4f30f5b483c')}
        confirmLabel={t.raw('texte2d0a54968ea')}
        confirmVariant="destructive"
        isPending={triggers.remove.isPending}
        onConfirm={() =>
          deleteTarget &&
          triggers.remove.mutate(
            { triggerId: deleteTarget.id },
            { onError, onSettled: () => setDeleteTarget(null) },
          )
        }
      />
    </section>
  );
}
