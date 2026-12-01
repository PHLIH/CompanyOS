'use client';

/**
 * A change's risk, drawn the same way on every surface that shows a change:
 * the Review row and pane, the change dialog, the session's result card and
 * Files › Proposed changes.
 *
 * - `RiskSignal`: one status glyph. A shield with a check for low risk, a
 *   plain shield for medium, a shield with a warning for high, a dashed ring
 *   when the change is not rated. The glyph is the only colour.
 * - `RiskBadge`: the glyph and the level in a small bordered pill
 *   (`PROPERTY_BADGE`, the same pill as the Review pane's status), plus at
 *   most one reason after it. For a row or a header.
 * - `RiskSummary`: what to do about the level, and every reason. For the
 *   Review pane, under its property row.
 */

import {
  CircleDashedIcon,
  ShieldCheckIcon,
  ShieldIcon,
  ShieldWarningIcon,
  type Icon as PhosphorIcon,
} from '@phosphor-icons/react';
import { useTranslations } from '../../i18n';
import { cn } from '../../internal/lib/utils';
import { Badge } from '../../primitives/badge';
import type { ReviewRisk } from './types';

/**
 * The small bordered pill of a change's properties (status, risk, author,
 * time). `Badge` is mono and uppercase by default, which reads as code; a
 * property reads as a word.
 */
export const PROPERTY_BADGE =
  'h-6 gap-1.5 px-2 font-sans text-xs font-normal tracking-normal normal-case [&>svg]:!size-3.5';

/** The glyph and the colour of each level. `none`: not rated. */
const RISK_GLYPH: Record<ReviewRisk, { icon: PhosphorIcon; tone: string; weight: 'fill' | 'bold' }> = {
  none: { icon: CircleDashedIcon, tone: 'text-muted-foreground', weight: 'bold' },
  low: { icon: ShieldCheckIcon, tone: 'text-kortix-green', weight: 'fill' },
  medium: { icon: ShieldIcon, tone: 'text-kortix-orange', weight: 'fill' },
  high: { icon: ShieldWarningIcon, tone: 'text-kortix-red', weight: 'fill' },
};

/**
 * The risk as one status glyph. `pending`: the change still waits on someone,
 * so the glyph carries its colour; a settled change draws it neutral.
 * `small`: 14 px for a pill or a menu row; else a 20 px glyph centred in the
 * list row's 32 px leading slot.
 */
export function RiskSignal({
  risk,
  pending,
  small = false,
}: {
  risk: ReviewRisk;
  pending: boolean;
  small?: boolean;
}) {
  const tRisk = useTranslations('hardcodedUi.reviewRisk');
  const level = RISK_GLYPH[risk] ? risk : 'medium';
  const { icon: Glyph, tone, weight } = RISK_GLYPH[level];
  return (
    <span
      role="img"
      data-risk-glyph={level}
      aria-label={level === 'none' ? tRisk('notRated') : tRisk(`level.${level}`)}
      className={cn('flex shrink-0 items-center justify-center', small ? 'size-3.5' : 'size-8')}
    >
      <Glyph
        aria-hidden
        weight={weight}
        className={cn(small ? 'size-3.5' : 'size-5', pending ? tone : 'text-muted-foreground')}
      />
    </span>
  );
}

/** Low, medium or high: the levels a change can be rated. */
type ChangeRisk = Exclude<ReviewRisk, 'none'>;

const isChangeRisk = (risk: ReviewRisk | null | undefined): risk is ChangeRisk =>
  risk === 'low' || risk === 'medium' || risk === 'high';

/**
 * The glyph and "Medium risk" in a pill, with one reason after a dot when
 * given. Nothing for an unrated change (`risk` null) or a `none` rating.
 */
export function RiskBadge({
  risk,
  reason,
  pending = true,
  className,
}: {
  risk: ReviewRisk | null | undefined;
  reason?: string | null;
  pending?: boolean;
  className?: string;
}) {
  const tRisk = useTranslations('hardcodedUi.reviewRisk');
  if (!isChangeRisk(risk)) return null;
  return (
    <span
      data-testid="risk-badge"
      data-risk={risk}
      className={cn('text-muted-foreground flex min-w-0 items-center gap-1.5 text-xs', className)}
    >
      <Badge variant="outline" size="sm" className={PROPERTY_BADGE}>
        <RiskSignal risk={risk} pending={pending} small />
        {tRisk(`level.${risk}`)}
      </Badge>
      {reason ? (
        <>
          <span aria-hidden>·</span>
          <span className="truncate">{reason}</span>
        </>
      ) : null}
    </span>
  );
}

/**
 * The Review pane's risk pill when the change is not rated: the dashed ring
 * and "Checking risk…" while it waits, "Not rated yet" once settled.
 */
export function RiskPendingBadge({ pending }: { pending: boolean }) {
  const tRisk = useTranslations('hardcodedUi.reviewRisk');
  return (
    <Badge variant="outline" size="sm" data-testid="risk-badge" data-risk="none" className={PROPERTY_BADGE}>
      <RiskSignal risk="none" pending={false} small />
      <span className="text-muted-foreground">{pending ? tRisk('checking') : tRisk('notRated')}</span>
    </Badge>
  );
}

/**
 * The Review pane's risk block, under the property row that names the level:
 * what to do about it, then the reasons. A low-risk change shows only the
 * guidance; `blockers` (why it cannot merge now) show at every level.
 * Nothing for an unrated change: its pill says so.
 */
export function RiskSummary({
  risk,
  reasons,
  blockers = [],
  pending = true,
}: {
  risk: ReviewRisk | null | undefined;
  reasons: string[];
  blockers?: string[];
  pending?: boolean;
}) {
  const tRisk = useTranslations('hardcodedUi.reviewRisk');
  if (!isChangeRisk(risk)) {
    return blockers.length > 0 ? (
      <div data-testid="risk-summary" className="space-y-1.5">
        <ReasonList reasons={blockers} />
      </div>
    ) : null;
  }
  const lines = [...blockers, ...(risk === 'low' ? [] : reasons)];
  return (
    <div data-testid="risk-summary" data-risk={risk} data-pending={pending || undefined} className="space-y-1.5">
      <p className="text-foreground text-sm text-pretty">{tRisk(`guidance.${risk}`)}</p>
      {lines.length > 0 ? <ReasonList reasons={lines} /> : null}
    </div>
  );
}

function ReasonList({ reasons }: { reasons: string[] }) {
  return (
    <ul className="text-muted-foreground list-disc space-y-1 pl-5 text-sm">
      {reasons.map((reason) => (
        <li key={reason} className="text-pretty">
          {reason}
        </li>
      ))}
    </ul>
  );
}
