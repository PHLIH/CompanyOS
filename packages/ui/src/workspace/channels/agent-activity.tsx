'use client';

import { CaretDownIcon, PulseIcon, StopIcon } from '@phosphor-icons/react';
import { useEffect, useState } from 'react';

import { useTranslations } from '../../i18n';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import { Popover, PopoverContent, PopoverTrigger } from '../../primitives/popover';
import { TextShimmer } from '../../primitives/text-shimmer';
import { AuthorAvatar, AuthorStack } from './author-avatar';
import { activeTyping, typingSentence } from './model/conversation';
import { elapsedLabel } from './model/time-format';
import type { AgentRunView, TypingView } from './model/types';
import { TypingDots } from './typing-dots';

/** The current second, while `active`: an elapsed timer that ticks. */
export function useTick(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

export function isWorking(run: AgentRunView): boolean {
  return run.state === 'queued' || run.state === 'working';
}

export interface RunControls {
  stop?: (run: AgentRunView) => void;
  viewActivity?: (sessionId: string) => void;
}

/** "{agent} · {step}": queued and stepless runs show dots only. */
function RunLabel({ run }: { run: AgentRunView }) {
  const t = useTranslations('channels.agentRun');
  const step = run.state === 'queued' ? null : run.step;
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <span className="text-foreground shrink-0 font-medium">{run.agentLabel}</span>
      <span aria-hidden className="text-muted-foreground">
        ·
      </span>
      {step ? (
        <TextShimmer className="min-w-0 truncate" duration={1.2}>
          {step}
        </TextShimmer>
      ) : (
        <span className="text-muted-foreground flex items-center gap-1.5">
          <TypingDots />
          <span className="sr-only">{run.state === 'queued' ? t('queued') : t('working')}</span>
        </span>
      )}
    </span>
  );
}

/** One working run with its controls: the thread's line under the last reply, and a row of the strip's list. */
export function RunLine({ run, controls, now, className }: { run: AgentRunView; controls: RunControls; now: number; className?: string }) {
  const t = useTranslations('channels.agentRun');
  return (
    <div role="status" className={cn('flex min-w-0 items-center gap-2 text-xs', className)}>
      <AuthorAvatar author={{ kind: 'agent', id: run.agentName, name: run.agentLabel }} size="xs" />
      <RunLabel run={run} />
      <span className="text-muted-foreground shrink-0 tabular-nums">{elapsedLabel(Date.parse(run.startedAt), now)}</span>
      <span className="ml-auto flex shrink-0 items-center gap-0.5">
        {controls.stop ? (
          <Button variant="ghost" size="xs" aria-label={t('stopAgent', { name: run.agentLabel })} onClick={() => controls.stop?.(run)}>
            <StopIcon />
            {t('stop')}
          </Button>
        ) : null}
        {run.sessionId && controls.viewActivity ? (
          <Button variant="ghost" size="xs" onClick={() => controls.viewActivity?.(run.sessionId!)}>
            <PulseIcon />
            {t('viewActivity')}
          </Button>
        ) : null}
      </span>
    </div>
  );
}

/**
 * The strip under the channel composer while agents work here (Buzz 0.X
 * "Honey: Working"): the first agent's line with its step, and with more than
 * one a "+N" that opens the list, each row with Stop and View activity.
 */
export function AgentWorkingStrip({ runs, controls, className }: { runs: readonly AgentRunView[]; controls: RunControls; className?: string }) {
  const t = useTranslations('channels.agentRun');
  const working = runs.filter(isWorking);
  const now = useTick(working.length > 0);
  if (working.length === 0) return null;
  const [first, ...rest] = working;
  return (
    <div aria-live="polite" className={cn('flex h-7 items-center gap-2 px-5', className)}>
      <RunLine run={first!} controls={controls} now={now} className="min-w-0 flex-1" />
      {rest.length > 0 ? (
        <Popover>
          <PopoverTrigger asChild>
            <Button variant="ghost" size="xs" className="shrink-0">
              <AuthorStack authors={rest.map((run) => ({ kind: 'agent' as const, id: run.agentName, name: run.agentLabel }))} max={2} size="xs" />
              {t('moreWorking', { count: rest.length })}
              <CaretDownIcon />
            </Button>
          </PopoverTrigger>
          <PopoverContent align="end" side="top" className="w-96 p-2">
            <p className="text-muted-foreground px-1 pb-1.5 text-xs">{t('workingNow')}</p>
            <div className="flex flex-col gap-1">
              {working.map((run) => (
                <RunLine key={run.id} run={run} controls={controls} now={now} className="h-8 px-1" />
              ))}
            </div>
          </PopoverContent>
        </Popover>
      ) : null}
    </div>
  );
}

/** "Ana is typing" with the three dots, just above the composer. Holds its height so nothing jumps. */
export function TypingIndicator({
  entries,
  threadRootId,
  viewerId,
  className,
}: {
  entries: readonly TypingView[];
  threadRootId: string | null;
  viewerId: string | null;
  className?: string;
}) {
  const t = useTranslations('channels.typing');
  const [now, setNow] = useState(() => Date.now());
  const active = activeTyping(entries, threadRootId, viewerId, now);
  useEffect(() => {
    if (entries.length === 0) return;
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [entries.length]);
  const sentence = typingSentence(active.map((entry) => entry.name));
  return (
    <div aria-live="polite" className={cn('text-muted-foreground flex h-5 items-center gap-1.5 px-5 text-xs', className)}>
      {sentence ? (
        <>
          <TypingDots />
          <span className="truncate">{t(sentence.key, sentence.values)}</span>
        </>
      ) : null}
    </div>
  );
}
