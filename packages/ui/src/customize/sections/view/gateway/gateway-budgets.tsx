'use client';

import { useLocalizedUiCatalog } from '../../../../i18n/ui-catalog/use-localized-ui-catalog';
import { useLocale, useTranslations } from '../../../../i18n';
/**
 * Budget — the spend caps of this workspace's gateway, as one section of the
 * Costs tab, directly under the spend it caps.
 *
 * ## Three groups, one row shape
 *
 *  - The workspace cap: ONE line (`1,240 of 5,000 credits this month`), a
 *    meter, what happens at the limit and when it resets.
 *  - Targeted budgets: every budget that names a target (a model, an agent, a
 *    trigger, a source, a session, a gateway key) or splits its limit ("each
 *    session"), and every second cap of the same subject. One row each: who it
 *    limits, the meter, the period and reset ("Never resets" for `total`), the
 *    action and, for an "each" budget, the values with the most spend.
 *  - Member caps: one row per member, also when the member spent nothing this
 *    month (the budget carries `subject_email`).
 *
 * "Add budget" opens the full form: limit, period, action, the targets
 * ("Applies to") and the split ("Limit applies to"). A workspace or member cap
 * opens the same dialog without the targets. Editing sends `budget_id`, so the
 * API changes that budget and no other. A budget declared in kortix.yaml
 * (`origin: 'declared'`) is read-only: the API answers 409 `budget_declared`
 * to a write, so the row shows "Declared in kortix.yaml" instead of Edit and
 * Remove.
 *
 * ## Credits on screen, USD on the wire
 *
 * Spend and limits read in credits (1 credit = $0.01): a cap is an amount the
 * workspace spends, not a price. The API keeps `limit_usd` and `spent_usd`;
 * the dialog takes credits and sends `credits / 100` (`budgetLimitUsd`).
 *
 * ## Every meter reads its own budget's period
 *
 * A meter, its percentage and its alert read the budget's `spent_usd`: the
 * spend in that budget's hour, day, week, month or lifetime, the number the
 * gateway compares with the limit. An "each" budget's `spent_usd` is its
 * highest value. They used to read month-to-date spend, so a $20/day budget
 * with $15 today and $280 this month read 1400% under "Budget exceeded" while
 * the gateway still admitted requests (KRTX-1725). An older API sends no
 * `spent_usd`: see `periodSpend`.
 *
 * ## No per-GROUP cap
 *
 * `gateway_budget_scope` is `('project','member')`, and `gateway_budgets` has
 * no group column. A group cap is backend work, not a control this file may
 * invent.
 */

import { type ReactNode, useState } from 'react';

import { Button } from '../../../../primitives/button';
import {
  Alert as BannerAlert,
  AlertDescription as BannerAlertDescription,
  AlertTitle as BannerAlertTitle,
} from '../../../../primitives/alert';
import { ConfirmDialog } from '../../../../primitives/confirm-dialog';
import { Input } from '../../../../primitives/input';
import { Label } from '../../../../primitives/label';
import Loading from '../../../../primitives/loading';
import {
  Modal,
  ModalBody,
  ModalContent,
  ModalDescription,
  ModalFooter,
  ModalHeader,
  ModalTitle,
} from '../../../../primitives/modal';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../../../../primitives/select';
import { Tabs, TabsList, TabsTrigger } from '../../../../primitives/tabs';
import { errorToast, successToast } from '../../../../primitives/toast';
import { UserAvatar } from '../../../../primitives/user-avatar';
import {
  useCreateGatewayBudget,
  useDeleteGatewayBudget,
  useGatewayBudgets,
  useProjectModels,
  useSetGatewayBudget,
} from '@kortix/sdk/react';
import type { GatewayBudgetRow, GatewayMemberSpend } from '@kortix/sdk';
import { cn } from '../../../../internal/lib/utils';

import { CREDITS_PER_DOLLAR } from '@kortix/shared';

import { CostSection, fmtCredits } from './_metrics';
import { ModelPicker, ModelPickerButton } from './routing-parts';

type Period = GatewayBudgetRow['period'];
type Per = NonNullable<GatewayBudgetRow['per']>;
type Source = NonNullable<GatewayBudgetRow['source']>;
type Action = GatewayBudgetRow['action'];

const PERIOD_ORDER: Period[] = ['hour', 'day', 'week', 'month', 'total'];
const PERIOD_LABEL = {
  hour: 'periodHour',
  day: 'periodDay',
  week: 'periodWeek',
  month: 'periodMonth',
  total: 'periodTotal',
} as const;
const ACTIONS: { value: Action; label: string }[] = [
  { value: 'block', label: 'Block' },
  { value: 'warn', label: 'Warn only' },
];
const SOURCES: Source[] = ['member', 'trigger', 'channel', 'api', 'system', 'unattributed'];
const SOURCE_LABEL = {
  member: 'sourceMember',
  trigger: 'sourceTrigger',
  channel: 'sourceChannel',
  api: 'sourceApi',
  system: 'sourceSystem',
  unattributed: 'sourceUnattributed',
} as const;
const PERS: Per[] = ['member', 'session', 'agent', 'trigger', 'model'];
/** "each session" after a target: `Agent "x" · each session`. */
const EACH_LABEL = {
  member: 'eachMember',
  session: 'eachSession',
  agent: 'eachAgent',
  trigger: 'eachTrigger',
  model: 'eachModel',
} as const;
/** "Each session" alone, and the options of the split select. */
const PER_LABEL = {
  member: 'perMember',
  session: 'perSession',
  agent: 'perAgent',
  trigger: 'perTrigger',
  model: 'perModel',
} as const;
// "per day", "per week", "per month".
const PER_PERIOD_KEY = {
  day: 'text489b7ab47238',
  week: 'textcdca8801db76',
  month: 'text88b1d1a67e34',
} as const;
/** The budget line per period: "3,120 of 5,000 credits this month". */
const BUDGET_LINE = {
  day: 'budgetToday',
  week: 'budgetThisWeek',
  month: 'budgetThisMonth',
} as const;
/** The Select value of "no value": Base UI reads `''` as no selection. */
const ANY = '__any';

const TARGET_FIELDS = ['model', 'agent', 'trigger', 'source', 'session_id', 'key_id', 'per'] as const;

/** A budget that names no target and splits nothing: the workspace cap or a member cap. */
export function isPlainBudget(budget: GatewayBudgetRow): boolean {
  return TARGET_FIELDS.every((field) => !budget[field]);
}

/** Declared in kortix.yaml: the API refuses a write or a delete with 409 `budget_declared`. */
export function isDeclaredBudget(budget: Pick<GatewayBudgetRow, 'origin'>): boolean {
  return budget.origin === 'declared';
}

/**
 * Which budget each group shows. The workspace panel and each member row show
 * one plain budget (an editable one first); every other budget is a targeted
 * row, so no budget is hidden.
 */
export function partitionBudgets(budgets: GatewayBudgetRow[]): {
  project: GatewayBudgetRow | null;
  members: Map<string, GatewayBudgetRow>;
  others: GatewayBudgetRow[];
} {
  const pick = (list: GatewayBudgetRow[]) =>
    list.find((b) => !isDeclaredBudget(b)) ?? list[0] ?? null;
  const plain = budgets.filter(isPlainBudget);
  const project = pick(plain.filter((b) => b.scope === 'project'));
  const members = new Map<string, GatewayBudgetRow>();
  for (const b of plain) {
    if (b.scope !== 'member' || !b.subject_user_id || members.has(b.subject_user_id)) continue;
    const chosen = pick(
      plain.filter((m) => m.scope === 'member' && m.subject_user_id === b.subject_user_id),
    );
    if (chosen) members.set(b.subject_user_id, chosen);
  }
  const shown = new Set([project?.budget_id, ...[...members.values()].map((b) => b.budget_id)]);
  return { project, members, others: budgets.filter((b) => !shown.has(b.budget_id)) };
}

interface PeriodSpend {
  /** Spend in the budget's own period. */
  spent: number;
  /** `spent` as a percentage of the limit. */
  pct: number;
}

/**
 * A budget's spend this period, or null when it is unknown. An API older than
 * KRTX-1725 sends no `spent_usd`: month-to-date spend is the same number for a
 * monthly budget, and a daily or weekly budget gets no meter instead of a
 * false 0%.
 */
function periodSpend(
  budget: GatewayBudgetRow,
  projectMonthCost: number,
  members: GatewayMemberSpend[],
): PeriodSpend | null {
  let spent = budget.spent_usd;
  if (spent === undefined && budget.period === 'month' && isPlainBudget(budget)) {
    spent =
      budget.scope === 'project'
        ? projectMonthCost
        : (members.find((m) => m.user_id === budget.subject_user_id)?.cost ?? 0);
  }
  if (spent === undefined) return null;
  return { spent, pct: budget.limit_usd > 0 ? (spent / budget.limit_usd) * 100 : 0 };
}

/** The reset time in the viewer's time zone, with the zone named: a period ends at 00:00 UTC. */
function fmtReset(iso: string | undefined, locale: string): string | null {
  if (!iso) return null;
  return new Intl.DateTimeFormat(locale, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  }).format(new Date(iso));
}

// Calm by default, red only when over the cap. The 80% "approaching" warning
// is carried by the Alert, not by painting the bar amber.
function meterTone(pct: number): string {
  return pct >= 100 ? 'bg-destructive' : 'bg-foreground';
}

function Meter({ spent, limit, className }: { spent: number; limit: number; className?: string }) {
  const pct = limit > 0 ? (spent / limit) * 100 : 0;
  return (
    <div
      role="meter"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(Math.min(100, pct))}
      className={cn('bg-muted h-1.5 shrink-0 overflow-hidden rounded-full', className)}
    >
      <div
        className={cn('h-full rounded-full', meterTone(pct))}
        style={{ width: `${Math.min(100, pct)}%` }}
      />
    </div>
  );
}

/**
 * The words of a budget, localized: who it limits, its spend line, its limit
 * alone, its reset. One hook so every row and alert says the same thing.
 */
function useBudgetWords() {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const tCosts = useTranslations('gatewayCosts');
  const tBudgets = useTranslations('gatewayBudgets');
  const locale = useLocale();
  const credits = (usd: number) => fmtCredits(usd, locale);
  return {
    locale,
    credits,
    /** Who the budget limits: `Workspace`, `alice@…`, `Agent "x" · each session`. */
    subject(budget: GatewayBudgetRow, memberEmail?: string | null): string {
      const parts: string[] = [];
      if (budget.scope === 'member') {
        parts.push(memberEmail ?? budget.subject_email ?? tI18nComplete.raw('text239ee7bae236'));
      }
      if (budget.agent) parts.push(tBudgets('targetAgent', { name: budget.agent }));
      if (budget.trigger) parts.push(tBudgets('targetTrigger', { name: budget.trigger }));
      if (budget.source) parts.push(tBudgets(SOURCE_LABEL[budget.source]));
      if (budget.model) parts.push(tBudgets('targetModel', { name: budget.model }));
      if (budget.session_id) {
        parts.push(tBudgets('targetSession', { name: budget.session_id.slice(0, 12) }));
      }
      if (budget.key_id) parts.push(tBudgets('targetKey', { name: budget.key_id.slice(0, 8) }));
      if (budget.per) {
        parts.push(parts.length ? tBudgets(EACH_LABEL[budget.per]) : tBudgets(PER_LABEL[budget.per]));
      }
      return parts.length ? parts.join(' · ') : tI18nComplete.raw('text985959785319');
    },
    /** "1,500 of 2,000 credits today". */
    line(period: Period, spent: number, limit: number): string {
      const values = { spent: credits(spent), limit: credits(limit) };
      if (period === 'hour') return tBudgets('lineHour', values);
      if (period === 'total') return tBudgets('lineTotal', values);
      return tCosts(BUDGET_LINE[period], values);
    },
    /** "2,000 credits per day": the limit when the spend is unknown. */
    limitOnly(period: Period, limit: number): string {
      const per =
        period === 'hour'
          ? tBudgets('perHour')
          : period === 'total'
            ? tBudgets('perTotal')
            : tI18nComplete.raw(PER_PERIOD_KEY[period]);
      return `${credits(limit)} ${tI18nComplete.raw('textbe379a30f1aa')} ${per}`;
    },
    /** "Resets Oct 14, 12:00 AM UTC", "Never resets", or null when unknown. */
    reset(budget: GatewayBudgetRow): string | null {
      if (budget.period === 'total') return tBudgets('neverResets');
      const at = fmtReset(budget.resets_at, locale);
      return at ? tI18nComplete('text2b8fcd81df9b', { value0: at }) : null;
    },
    action(action: Action): string {
      return action === 'block' ? tCosts('blocksAtLimit') : tCosts('warnsAtLimit');
    },
  };
}

type EditTarget =
  | { kind: 'project' }
  | { kind: 'member'; subjectUserId: string; email: string | null }
  | { kind: 'targeted' };

/** The fields the dialog sends: the limit, period and action, plus the targets in the full form. */
export interface BudgetFormValue {
  limit_usd: number;
  period: Period;
  action: Action;
  scope?: 'project' | 'member';
  subject_user_id?: string | null;
  model?: string | null;
  agent?: string | null;
  trigger?: string | null;
  source?: Source | null;
  per?: Per | null;
}

/**
 * The whole budget feature as one Costs section: a title row with the
 * workspace cap's action, the workspace cap's panel, the targeted budgets,
 * then the member caps. Renders bare — no scroll container and no page
 * padding — so `GatewayOverview` can drop it into its column.
 */
export function GatewayBudgetSection({
  projectId,
  canWrite = false,
}: {
  projectId: string;
  canWrite?: boolean;
}) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const t = useTranslations('gatewayCosts');
  const tBudgets = useTranslations('gatewayBudgets');
  const words = useBudgetWords();
  const { data } = useGatewayBudgets(projectId);
  const setBudget = useSetGatewayBudget(projectId);
  const createBudget = useCreateGatewayBudget(projectId);
  const delBudget = useDeleteGatewayBudget(projectId);
  const [editing, setEditing] = useState<{
    target: EditTarget;
    existing: GatewayBudgetRow | null;
  } | null>(null);
  const [removing, setRemoving] = useState<GatewayBudgetRow | null>(null);

  const budgets = data?.budgets ?? [];
  const members = data?.members ?? [];
  const groups = partitionBudgets(budgets);
  // `members` lists spend this month only. A member cap gets a row without it,
  // so it can be read, edited and removed.
  const rows: GatewayMemberSpend[] = [
    ...members,
    ...[...groups.members.values()]
      .filter((b) => !members.some((m) => m.user_id === b.subject_user_id))
      .map((b) => ({
        user_id: b.subject_user_id,
        email: b.subject_email ?? null,
        requests: 0,
        cost: 0,
        tokens: 0,
      })),
  ];
  const emailOf = (userId: string | null) =>
    rows.find((m) => m.user_id === userId)?.email ?? null;
  const spendOf = (b: GatewayBudgetRow) => periodSpend(b, data?.project_spend.cost ?? 0, members);
  const projectBudget = groups.project;
  const projectSpend = projectBudget ? spendOf(projectBudget) : null;
  const projectDeclared = projectBudget ? isDeclaredBudget(projectBudget) : false;

  const remove = (budget: GatewayBudgetRow) =>
    delBudget.mutate(budget.budget_id, {
      onSuccess: () => {
        setRemoving(null);
        successToast(tI18nComplete.raw('text663742f42a78'));
      },
      onError: (e) =>
        errorToast(e instanceof Error ? e.message : tI18nComplete.raw('text8a345d23f9f6')),
    });

  const save = (input: BudgetFormValue) => {
    if (!editing) return;
    const done = {
      onSuccess: () => {
        successToast(tI18nComplete.raw('text27593c2cec19'));
        setEditing(null);
      },
      onError: (e: unknown) =>
        errorToast(e instanceof Error ? e.message : tI18nComplete.raw('text1ff455ad5cf0')),
    };
    const { target, existing } = editing;
    // An existing budget is changed by id: a second cap of the same subject
    // (another period, or one declared in kortix.yaml) stays as it is.
    if (existing) setBudget.mutate({ budget_id: existing.budget_id, ...input }, done);
    else if (target.kind === 'targeted') createBudget.mutate(input, done);
    else {
      setBudget.mutate(
        {
          scope: target.kind,
          subject_user_id: target.kind === 'member' ? target.subjectUserId : null,
          ...input,
        },
        done,
      );
    }
  };

  // Every budget alerts at 80%, a member cap also when its member has no
  // spend this month: a week can start in the previous month.
  const alerts = budgets
    .flatMap((b) => {
      const spend = spendOf(b);
      if (!spend || spend.pct < 80) return [];
      return [{ budget: b, label: words.subject(b, emailOf(b.subject_user_id)), pct: spend.pct }];
    })
    .sort((a, b) => b.pct - a.pct);
  const exceeded = alerts.some((a) => a.pct >= 100);
  const projectReset = projectBudget ? words.reset(projectBudget) : null;

  return (
    <CostSection
      title={tI18nComplete.raw('text1c6225ec7092')}
      description={tI18nComplete.raw('textbf9a0f6614bb')}
      action={
        canWrite && !projectDeclared ? (
          <div className="flex shrink-0 items-center gap-1">
            {projectBudget && (
              <Button size="sm" variant="ghost" onClick={() => setRemoving(projectBudget)}>
                {tI18nComplete.raw('textc3812fc4acb8')}
              </Button>
            )}
            <Button
              size="sm"
              variant="secondary"
              onClick={() => setEditing({ target: { kind: 'project' }, existing: projectBudget })}
            >
              {projectBudget ? t('editBudget') : tI18nComplete.raw('textdf4e88af065d')}
            </Button>
          </div>
        ) : undefined
      }
      className="basis-auto"
    >
      {alerts.length > 0 && (
        <BannerAlert variant={exceeded ? 'destructive' : 'warning'}>
          <BannerAlertTitle>
            {exceeded
              ? tI18nComplete.raw('text7689a34422be')
              : tI18nComplete.raw('text05126477f420')}
          </BannerAlertTitle>
          <BannerAlertDescription>
            {alerts.map((a) => {
              const reset = a.budget.period === 'total' ? null : fmtReset(a.budget.resets_at, words.locale);
              return (
                <div key={a.budget.budget_id} className="tabular-nums">
                  {a.label} —{' '}
                  {a.pct >= 100
                    ? tI18nComplete.raw('text2743ed9c1ab8')
                    : tI18nComplete('texteb5de9e6bbb3', { value0: Math.round(a.pct) })}
                  {reset ? ` · ${tI18nComplete('text2b8fcd81df9b', { value0: reset })}` : null}
                </div>
              );
            })}
          </BannerAlertDescription>
        </BannerAlert>
      )}

      <div
        className="border-border bg-surface flex flex-col gap-2.5 rounded-md border p-4"
        data-gateway-budget=""
      >
        <div className="flex items-baseline justify-between gap-3 text-xs">
          <span className="text-foreground">{tI18nComplete.raw('text985959785319')}</span>
          {projectBudget ? (
            <span className="text-muted-foreground text-right tabular-nums">
              <span className="text-foreground">
                {projectSpend
                  ? words.line(projectBudget.period, projectSpend.spent, projectBudget.limit_usd)
                  : words.limitOnly(projectBudget.period, projectBudget.limit_usd)}
              </span>{' '}
              · {words.action(projectBudget.action)}
            </span>
          ) : (
            <span className="text-muted-foreground">{t('noCapUnlimited')}</span>
          )}
        </div>
        {/* No meter for a cap whose period spend is unknown: an empty bar would
            read as 0%. */}
        {(!projectBudget || projectSpend) && (
          <Meter spent={projectSpend?.spent ?? 0} limit={projectBudget?.limit_usd ?? 0} />
        )}
        {projectReset || projectDeclared ? (
          <p className="text-muted-foreground text-xs tabular-nums">
            {[projectReset, projectDeclared ? tBudgets('declared') : null]
              .filter(Boolean)
              .join(' · ')}
          </p>
        ) : null}
      </div>

      {groups.others.length > 0 || canWrite ? (
        <>
          <div className="text-muted-foreground flex items-baseline justify-between gap-3 pt-3 text-xs">
            <span>{tBudgets('otherBudgets')}</span>
            {canWrite ? (
              <TextAction onClick={() => setEditing({ target: { kind: 'targeted' }, existing: null })}>
                {tBudgets('addBudget')}
              </TextAction>
            ) : null}
          </div>
          <div
            className="border-border bg-surface flex flex-col rounded-md border px-4"
            data-gateway-targeted-budgets=""
          >
            {groups.others.length === 0 ? (
              <p className="text-muted-foreground py-3 text-xs">{tBudgets('otherEmpty')}</p>
            ) : (
              groups.others.map((b) => (
                <TargetedBudgetRow
                  key={b.budget_id}
                  budget={b}
                  spend={spendOf(b)}
                  emailOf={emailOf}
                  canWrite={canWrite}
                  onEdit={() => setEditing({ target: { kind: 'targeted' }, existing: b })}
                  onRemove={() => setRemoving(b)}
                />
              ))
            )}
          </div>
        </>
      ) : null}

      {rows.length > 0 && (
        <>
          <div className="text-muted-foreground flex items-baseline justify-between gap-3 pt-3 text-xs">
            <span>{t('memberCaps')}</span>
            <span className="tabular-nums">{t('membersWithSpend', { count: members.length })}</span>
          </div>
          <div
            className="border-border bg-surface flex flex-col rounded-md border px-4 pb-1"
            data-gateway-member-caps=""
          >
            {rows.map((m) => {
              const budget = m.user_id ? (groups.members.get(m.user_id) ?? null) : null;
              return (
                <MemberRow
                  key={m.user_id ?? 'unknown'}
                  member={m}
                  budget={budget}
                  spend={budget ? spendOf(budget) : null}
                  canWrite={canWrite}
                  onSetCap={() =>
                    m.user_id &&
                    setEditing({
                      target: { kind: 'member', subjectUserId: m.user_id, email: m.email },
                      existing: budget,
                    })
                  }
                  onRemove={(id) => {
                    const target = budgets.find((b) => b.budget_id === id);
                    if (target) setRemoving(target);
                  }}
                />
              );
            })}
          </div>
        </>
      )}

      {editing && (
        <BudgetDialog
          projectId={projectId}
          target={editing.target}
          existing={editing.existing}
          members={rows}
          saving={setBudget.isPending || createBudget.isPending}
          onClose={() => setEditing(null)}
          onSave={save}
        />
      )}

      <ConfirmDialog
        open={removing !== null}
        onOpenChange={(open) => (open ? undefined : setRemoving(null))}
        title={tBudgets('removeTitle')}
        description={tBudgets('removeDescription', {
          label: removing ? words.subject(removing, emailOf(removing.subject_user_id)) : '',
        })}
        confirmLabel={tBudgets('removeConfirm')}
        confirmVariant="destructive"
        isPending={delBudget.isPending}
        onConfirm={() => removing && remove(removing)}
      />
    </CostSection>
  );
}

/**
 * One targeted budget: who it limits and its spend line on the first row, the
 * meter, then the action, reset and (for an "each" budget) the values with
 * the most spend. A declared budget shows where it is declared instead of
 * Edit and Remove.
 */
export function TargetedBudgetRow({
  budget,
  spend,
  emailOf,
  canWrite,
  onEdit,
  onRemove,
}: {
  budget: GatewayBudgetRow;
  spend: PeriodSpend | null;
  emailOf: (userId: string | null) => string | null;
  canWrite: boolean;
  onEdit: () => void;
  onRemove: () => void;
}) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const tBudgets = useTranslations('gatewayBudgets');
  const words = useBudgetWords();
  const declared = isDeclaredBudget(budget);
  const line = spend
    ? words.line(budget.period, spend.spent, budget.limit_usd)
    : words.limitOnly(budget.period, budget.limit_usd);
  const topName = (value: string) =>
    budget.per === 'member'
      ? (emailOf(value) ?? tI18nComplete.raw('text29824c5acaf8'))
      : budget.per === 'session'
        ? value.slice(0, 12)
        : value;
  const top = (budget.top ?? [])
    .slice(0, 3)
    .map((entry) => `${topName(entry.value)} ${words.credits(entry.spent_usd)}`)
    .join(' · ');
  const meta = [words.action(budget.action), words.reset(budget)].filter(Boolean).join(' · ');
  return (
    <div
      className="border-border flex flex-col gap-2 border-b py-3 last:border-b-0"
      data-targeted-budget=""
    >
      <div className="flex items-baseline gap-3 text-xs">
        <span className="text-foreground min-w-0 flex-1 truncate">
          {words.subject(budget, emailOf(budget.subject_user_id))}
        </span>
        <span className="text-foreground shrink-0 text-right tabular-nums">
          {budget.per && spend ? tBudgets('highest', { line }) : line}
        </span>
        {declared ? (
          <span className="text-muted-foreground shrink-0">{tBudgets('declared')}</span>
        ) : canWrite ? (
          <div className="flex shrink-0 items-center gap-3">
            <TextAction onClick={onEdit}>{tBudgets('edit')}</TextAction>
            <TextAction onClick={onRemove}>{tI18nComplete.raw('textc3812fc4acb8')}</TextAction>
          </div>
        ) : null}
      </div>
      {spend ? <Meter spent={spend.spent} limit={budget.limit_usd} /> : null}
      <p className="text-muted-foreground text-xs tabular-nums">{meta}</p>
      {top ? (
        <p className="text-muted-foreground truncate text-xs tabular-nums">
          {tBudgets('mostSpend', { list: top })}
        </p>
      ) : null}
    </div>
  );
}

/**
 * One member's spend and cap, on one row. A member with a cap gets a real
 * meter and "N% of cap"; without one, the row says so instead of charting the
 * member against the biggest spender, which looks like a limit and is not one.
 * With a cap, the figure is the spend in the cap's period; without one, it is
 * this month's spend. A cap whose spend is unknown (`spend` null) shows its
 * limit only. A cap declared in kortix.yaml has no controls.
 */
export function MemberRow({
  member,
  budget,
  spend = null,
  canWrite,
  onSetCap,
  onRemove,
}: {
  member: GatewayMemberSpend;
  budget: GatewayBudgetRow | null;
  spend?: PeriodSpend | null;
  canWrite: boolean;
  onSetCap: () => void;
  onRemove: (id: string) => void;
}) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const t = useTranslations('gatewayCosts');
  const tBudgets = useTranslations('gatewayBudgets');
  const words = useBudgetWords();
  const label = member.email ?? tI18nComplete.raw('text29824c5acaf8');
  const declared = budget ? isDeclaredBudget(budget) : false;
  return (
    <div
      className="border-border flex min-h-12 items-center gap-3 border-b py-1.5 last:border-b-0"
      data-member-row=""
    >
      <UserAvatar email={member.email ?? ''} size="sm" />
      <span className="text-foreground min-w-0 flex-1 truncate text-xs">{label}</span>
      <span className="text-foreground w-20 shrink-0 text-right text-xs tabular-nums">
        {words.credits(budget && spend ? spend.spent : member.cost)}
      </span>
      {budget ? (
        <div className="hidden w-48 shrink-0 items-center gap-3 sm:flex">
          {spend ? (
            <>
              <Meter spent={spend.spent} limit={budget.limit_usd} className="flex-1" />
              <span className="text-muted-foreground shrink-0 text-xs tabular-nums">
                {t('ofLimit', {
                  pct: Math.round(spend.pct),
                  limit: words.credits(budget.limit_usd),
                })}
              </span>
            </>
          ) : (
            <span className="text-muted-foreground flex-1 text-right text-xs tabular-nums">
              {words.limitOnly(budget.period, budget.limit_usd)}
            </span>
          )}
        </div>
      ) : (
        <span className="text-muted-foreground w-18 shrink-0 text-xs">{t('noCap')}</span>
      )}
      {declared ? (
        <span className="text-muted-foreground shrink-0 text-xs">{tBudgets('declared')}</span>
      ) : canWrite ? (
        <div className="flex shrink-0 items-center justify-end gap-3">
          {budget ? (
            <>
              <TextAction onClick={onSetCap}>{t('editCap')}</TextAction>
              <TextAction onClick={() => onRemove(budget.budget_id)}>
                {tI18nComplete.raw('textc3812fc4acb8')}
              </TextAction>
            </>
          ) : (
            <TextAction onClick={onSetCap}>{tI18nComplete.raw('text05ba3d9821ab')}</TextAction>
          )}
        </div>
      ) : null}
    </div>
  );
}

/** A quiet text button: the budget's controls sit in the list's own type. */
function TextAction({ onClick, children }: { onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="text-foreground hover:text-muted-foreground focus-visible:ring-ring/50 rounded-sm text-xs font-medium outline-none focus-visible:ring-2"
    >
      {children}
    </button>
  );
}

/** The limit field's starting text: the stored USD limit in whole credits. */
export function budgetLimitInput(existing: Pick<GatewayBudgetRow, 'limit_usd'> | null): string {
  return existing ? String(Math.round(existing.limit_usd * CREDITS_PER_DOLLAR)) : '';
}

/** The limit field (whole credits) as the `limit_usd` the API takes, or null when not a positive amount. */
export function budgetLimitUsd(input: string): number | null {
  const credits = Number(input);
  if (!input || !Number.isFinite(credits) || credits <= 0) return null;
  return credits / CREDITS_PER_DOLLAR;
}

/** The targets of the full form, as typed: empty text and "Any" are no target. */
export interface BudgetTargetsDraft {
  memberId: string | null;
  model: string | null;
  agent: string;
  trigger: string;
  source: Source | null;
  per: Per | null;
}

/**
 * The target fields the API takes for a draft. Every field is named, `null`
 * when unset, so an edit by `budget_id` clears a target the person removed.
 */
export function budgetTargetsInput(draft: BudgetTargetsDraft): Omit<
  BudgetFormValue,
  'limit_usd' | 'period' | 'action'
> {
  return {
    scope: draft.memberId ? 'member' : 'project',
    subject_user_id: draft.memberId,
    model: draft.model,
    agent: draft.agent.trim() || null,
    trigger: draft.trigger.trim() || null,
    source: draft.source,
    per: draft.per,
  };
}

/** The split a target already fixes: "each agent" means nothing once the budget names an agent. */
export function perTaken(draft: BudgetTargetsDraft, sessionId?: string | null): Set<Per> {
  const taken = new Set<Per>();
  if (draft.memberId) taken.add('member');
  if (draft.model) taken.add('model');
  if (draft.agent.trim()) taken.add('agent');
  if (draft.trigger.trim()) taken.add('trigger');
  if (sessionId) taken.add('session');
  return taken;
}

/**
 * The budget form: an amount in credits, a period and what happens at the
 * limit. A targeted budget adds "Applies to" (member, model, agent, trigger,
 * what started the session) and "Limit applies to" (the split).
 */
function BudgetDialog({
  projectId,
  target,
  existing,
  members,
  saving,
  onClose,
  onSave,
}: {
  projectId: string;
  target: EditTarget;
  existing: GatewayBudgetRow | null;
  members: GatewayMemberSpend[];
  saving: boolean;
  onClose: () => void;
  onSave: (input: BudgetFormValue) => void;
}) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const tBudgets = useTranslations('gatewayBudgets');
  const words = useBudgetWords();
  const full = target.kind === 'targeted';
  const [limit, setLimit] = useState(() => budgetLimitInput(existing));
  const [period, setPeriod] = useState<Period>(existing?.period ?? 'month');
  const [action, setAction] = useState<Action>(existing?.action ?? 'block');
  const [targets, setTargets] = useState<BudgetTargetsDraft>(() => ({
    memberId: existing?.scope === 'member' ? existing.subject_user_id : null,
    model: existing?.model ?? null,
    agent: existing?.agent ?? '',
    trigger: existing?.trigger ?? '',
    source: existing?.source ?? null,
    per: existing?.per ?? null,
  }));
  const taken = perTaken(targets, existing?.session_id);
  // A target that fixes the split's dimension clears the split.
  const update = (patch: Partial<BudgetTargetsDraft>) =>
    setTargets((current) => {
      const next = { ...current, ...patch };
      return next.per && perTaken(next, existing?.session_id).has(next.per)
        ? { ...next, per: null }
        : next;
    });

  const limitUsd = budgetLimitUsd(limit);
  const periods = PERIOD_ORDER.map((value) => ({ value, label: tBudgets(PERIOD_LABEL[value]) }));
  const actions = useLocalizedUiCatalog(ACTIONS);

  const title =
    target.kind === 'project'
      ? tI18nComplete.raw('textedfb4ed7afaf')
      : target.kind === 'member'
        ? tI18nComplete.raw('text10dbcac3bc2c')
        : existing
          ? tBudgets('editBudget')
          : tBudgets('addBudget');
  const description =
    target.kind === 'project'
      ? tBudgets('capWorkspace')
      : target.kind === 'member'
        ? target.email
          ? tBudgets('capMember', { who: target.email })
          : tBudgets('capWorkspace')
        : existing
          ? words.subject(existing)
          : tBudgets('addDescription');

  return (
    <Modal open onOpenChange={(next) => (next ? undefined : onClose())}>
      <ModalContent className={full ? 'sm:max-w-lg' : 'sm:max-w-md'}>
        <ModalHeader>
          <ModalTitle>{title}</ModalTitle>
          <ModalDescription>{description}</ModalDescription>
        </ModalHeader>
        <ModalBody className="max-h-[70vh] space-y-4 overflow-y-auto">
          <div className="space-y-1.5">
            <Label htmlFor="budget-limit">{tI18nComplete.raw('textfaaf56a699c2')}</Label>
            <Input
              id="budget-limit"
              autoFocus
              size="md"
              inputMode="numeric"
              className="tabular-nums"
              placeholder={tI18nComplete.raw('textc86ce3b8097b')}
              value={limit}
              onChange={(e) => setLimit(e.target.value.replace(/[^0-9]/g, ''))}
            />
          </div>
          <div className="space-y-1.5">
            <Label>{tI18nComplete.raw('text6e795d4d3cc2')}</Label>
            <PillGroup
              label={tI18nComplete.raw('text6e795d4d3cc2')}
              options={periods}
              value={period}
              onChange={setPeriod}
              disabled={saving}
            />
          </div>
          <div className="space-y-1.5">
            <Label>{tI18nComplete.raw('textcfac8a356cfe')}</Label>
            <PillGroup
              label={tI18nComplete.raw('textcfac8a356cfe')}
              options={actions}
              value={action}
              onChange={setAction}
              disabled={saving}
            />
            <p className="text-muted-foreground text-xs text-pretty">
              {action === 'block'
                ? tI18nComplete.raw('textb66d289c5384')
                : tI18nComplete.raw('textbd5edd378cd3')}
            </p>
          </div>
          {full ? (
            <fieldset disabled={saving} className="space-y-3 pt-1">
              <legend className="text-foreground pb-3 text-sm font-medium">
                {tBudgets('appliesTo')}
              </legend>
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label>{tBudgets('member')}</Label>
                  <Select
                    value={targets.memberId ?? ANY}
                    onValueChange={(v) => update({ memberId: v === ANY ? null : v })}
                  >
                    <SelectTrigger size="md" className="w-full px-3" aria-label={tBudgets('member')}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value={ANY}>{tBudgets('anyMember')}</SelectItem>
                      {members
                        .filter((m): m is GatewayMemberSpend & { user_id: string } => !!m.user_id)
                        .map((m) => (
                          <SelectItem key={m.user_id} value={m.user_id}>
                            {m.email ?? tI18nComplete.raw('text29824c5acaf8')}
                          </SelectItem>
                        ))}
                      {targets.memberId && !members.some((m) => m.user_id === targets.memberId) ? (
                        <SelectItem value={targets.memberId}>
                          {existing?.subject_email ?? tI18nComplete.raw('text29824c5acaf8')}
                        </SelectItem>
                      ) : null}
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-1.5">
                  <Label>{tBudgets('model')}</Label>
                  <BudgetModelField
                    projectId={projectId}
                    value={targets.model}
                    onChange={(model) => update({ model })}
                    disabled={saving}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="budget-agent">{tBudgets('agent')}</Label>
                  <Input
                    id="budget-agent"
                    size="md"
                    placeholder={tBudgets('anyAgent')}
                    value={targets.agent}
                    onChange={(e) => update({ agent: e.target.value })}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="budget-trigger">{tBudgets('trigger')}</Label>
                  <Input
                    id="budget-trigger"
                    size="md"
                    placeholder={tBudgets('anyTrigger')}
                    value={targets.trigger}
                    onChange={(e) => update({ trigger: e.target.value })}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label>{tBudgets('source')}</Label>
                  <Select
                    value={targets.source ?? ANY}
                    onValueChange={(v) => update({ source: v === ANY ? null : (v as Source) })}
                  >
                    <SelectTrigger size="md" className="w-full px-3" aria-label={tBudgets('source')}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value={ANY}>{tBudgets('anySource')}</SelectItem>
                      {SOURCES.map((source) => (
                        <SelectItem key={source} value={source}>
                          {tBudgets(SOURCE_LABEL[source])}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-1.5">
                  <Label>{tBudgets('per')}</Label>
                  <Select
                    value={targets.per ?? ANY}
                    onValueChange={(v) => update({ per: v === ANY ? null : (v as Per) })}
                  >
                    <SelectTrigger size="md" className="w-full px-3" aria-label={tBudgets('per')}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value={ANY}>{tBudgets('perNone')}</SelectItem>
                      {PERS.map((per) => (
                        <SelectItem key={per} value={per} disabled={taken.has(per)}>
                          {tBudgets(PER_LABEL[per])}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              </div>
            </fieldset>
          ) : null}
        </ModalBody>
        <ModalFooter className="sm:justify-between">
          <Button type="button" variant="outline-ghost" onClick={onClose}>
            {tI18nComplete.raw('text19766ed6ccb2')}
          </Button>
          <Button
            disabled={limitUsd === null || saving}
            onClick={() =>
              limitUsd !== null &&
              onSave({
                limit_usd: limitUsd,
                period,
                action,
                ...(full ? budgetTargetsInput(targets) : {}),
              })
            }
          >
            {saving ? <Loading className="size-4 shrink-0" /> : null}
            {tI18nComplete.raw('text6520b66830b2')}
          </Button>
        </ModalFooter>
      </ModalContent>
    </Modal>
  );
}

/** The model target: the Routing tab's model picker, with "Any model" first. */
function BudgetModelField({
  projectId,
  value,
  onChange,
  disabled,
}: {
  projectId: string;
  value: string | null;
  onChange: (model: string | null) => void;
  disabled?: boolean;
}) {
  const tBudgets = useTranslations('gatewayBudgets');
  const models = useProjectModels(projectId);
  return (
    <ModelPicker
      models={models}
      selected={value ? [value] : []}
      disabled={disabled}
      onToggle={(model) => onChange(model === value ? null : model)}
      leading={{ label: tBudgets('anyModel'), active: value === null, onSelect: () => onChange(null) }}
      trigger={
        <ModelPickerButton
          wire={value}
          models={models}
          placeholder={tBudgets('anyModel')}
          size="lg"
          className="w-full justify-between px-3"
          aria-label={tBudgets('model')}
        />
      }
    />
  );
}

/** A choice of a few values: the design-system segmented control. */
function PillGroup<T extends string>({
  label,
  options,
  value,
  onChange,
  disabled,
}: {
  label: string;
  options: { value: T; label: string }[];
  value: T;
  onChange: (v: T) => void;
  disabled?: boolean;
}) {
  return (
    <Tabs
      value={value}
      onValueChange={(next) => {
        const option = options.find((o) => o.value === next);
        if (option) onChange(option.value);
      }}
    >
      <TabsList className="w-full" aria-label={label}>
        {options.map((o) => (
          <TabsTrigger key={o.value} value={o.value} disabled={disabled} className="flex-1">
            {o.label}
          </TabsTrigger>
        ))}
      </TabsList>
    </Tabs>
  );
}
