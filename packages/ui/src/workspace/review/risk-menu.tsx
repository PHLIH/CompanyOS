'use client';

/**
 * The pane's risk property as a menu: Low, Medium, High, the current level
 * checked. Picking one sets the risk for the change's current head
 * (`setChangeRequestRisk`); the next push clears it. Raising always works;
 * the server refuses a lower level for anything but documents, tables and
 * images, and the host names its reason in a plain toast.
 */

import { useTranslations } from '../../i18n';
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../../primitives/dropdown-menu';
import { cn } from '../../internal/lib/utils';
import { RiskBadge, RiskPendingBadge, RiskSignal } from './risk-badge';
import type { ReviewItem, ReviewRisk } from './types';

type Change = Extract<ReviewItem, { kind: 'change' }>;
export type SettableRisk = 'low' | 'medium' | 'high';
const LEVELS: SettableRisk[] = ['low', 'medium', 'high'];

export function RiskMenu({
  item,
  onSetRisk,
  busy = false,
}: {
  item: Change;
  /** Absent: the property is plain text (the viewer may not merge, or the change is settled). */
  onSetRisk?: (level: SettableRisk) => void;
  busy?: boolean;
}) {
  const t = useTranslations('hardcodedUi.reviewV2.risk');
  const tRisk = useTranslations('hardcodedUi.reviewRisk');
  const waiting = item.status === 'needs_you';
  const rated = item.detail.riskReasons !== undefined || item.detail.riskOverride !== undefined;
  const badge = rated ? <RiskBadge risk={item.risk} pending={waiting} /> : <RiskPendingBadge pending={waiting} />;
  if (!onSetRisk) return badge;
  const override = item.detail.riskOverride;
  const current: ReviewRisk | null = rated ? item.risk : null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          data-testid="risk-menu"
          aria-label={t('label')}
          disabled={busy}
          className={cn(
            'hover:text-foreground focus-visible:ring-ring duration-fast -mx-1 inline-flex items-center rounded-sm px-1 transition-colors focus-visible:ring-2 focus-visible:outline-none',
            '[&_[data-testid=risk-badge]]:hover:text-foreground disabled:opacity-50',
          )}
        >
          {badge}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-56">
        <DropdownMenuLabel>{t('label')}</DropdownMenuLabel>
        {LEVELS.map((level) => (
          <DropdownMenuCheckboxItem
            key={level}
            data-level={level}
            checked={current === level}
            onCheckedChange={() => {
              if (current !== level) onSetRisk(level);
            }}
          >
            <RiskSignal risk={level} pending small />
            {tRisk(`level.${level}`)}
          </DropdownMenuCheckboxItem>
        ))}
        {override ? (
          <>
            <DropdownMenuSeparator />
            <p className="text-muted-foreground px-2 py-1.5 text-xs text-pretty">
              {override.byName ? t('setBy', { name: override.byName }) : t('setByPerson')}
              {override.computedRisk && override.computedRisk !== 'none'
                ? ` ${t('computed', { level: tRisk(`level.${override.computedRisk}`) })}`
                : ''}
            </p>
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
