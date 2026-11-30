'use client';

import { useEffect, useState } from 'react';

import { useTranslations } from '../../i18n';
import { cn } from '../../lib/utils';
import { CountBadge } from '../../primitives/count-badge';
import Hint from '../../primitives/hint';
import type { SidebarConversation } from './channels-data';
import { elapsedLabel } from './model/time-format';

/** The elapsed time of the earliest working run on a row, ticking every second. */
export function WorkingTimer({ startedAt, count, label }: { startedAt: string; count: number; label: string }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, []);
  const elapsed = elapsedLabel(Date.parse(startedAt), now);
  return (
    <Hint label={label} side="right">
      <span className="bg-kortix-green/15 text-foreground shrink-0 rounded-full px-1.5 text-xs tabular-nums">
        {count > 1 ? `${elapsed} (${count})` : elapsed}
      </span>
    </Hint>
  );
}

/** The trailing slot every conversation row shares: timer, else count, else dot. */
export function RowTrail({ row }: { row: SidebarConversation }) {
  const t = useTranslations('channels.sidebar');
  const working = row.working;
  if (working.length > 0) {
    const earliest = working.reduce((a, b) => (a.startedAt < b.startedAt ? a : b));
    const label = working.length === 1 ? t('agentWorking', { name: earliest.agentLabel }) : t('agentsWorking', { name: earliest.agentLabel, count: working.length - 1 });
    return <WorkingTimer startedAt={earliest.startedAt} count={working.length} label={label} />;
  }
  if (row.kind !== 'channel' && row.unread > 0) return <CountBadge count={row.unread} tone="waiting" aria-label={t('unreadCount', { count: row.unread })} />;
  if (row.kind === 'channel' && (row.mentions > 0 || (!row.muted && row.unread > 0))) {
    return (
      <span className="flex w-2 shrink-0 items-center justify-end">
        <span aria-hidden className={cn('size-1.5 rounded-full', row.mentions > 0 ? 'bg-kortix-blue' : 'bg-foreground')} />
        <span className="sr-only">{row.mentions > 0 ? t('mentions', { count: row.mentions }) : t('unread')}</span>
      </span>
    );
  }
  return null;
}

