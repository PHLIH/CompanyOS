import { and, eq, sql } from 'drizzle-orm';
import { gatewayApiKeys, gatewayBudgetRules, gatewayBudgets, projectSessions } from '@kortix/db';
import { db } from '../shared/db';
import {
  BUDGET_PER,
  BUDGET_PERIODS,
  type BudgetPer,
  type Period,
  budgetDefinitionError,
  budgetRuleFromRow,
} from './budget-rules';
import { toWireModel } from './resolution/effective';

// Reads and writes of the gateway budgets for the REST routes and the
// kortix.yaml sync. Two tables hold them:
//
//   gateway_budgets       a plain workspace or member budget per day, week or
//                         month, made at runtime: the only shape API code from
//                         before spend controls can evaluate.
//   gateway_budget_rules  everything else: a target, `per`, `hour`/`total`,
//                         or a kortix.yaml declaration.
//
// Older API code reads gateway_budgets only, so during a rolling deploy or
// after a rollback it never counts a targeted row as a whole-workspace limit.
// A write that changes a budget's shape moves it between the tables and keeps
// its id. Declared budgets (origin 'declared') change only through kortix.yaml.

export const MAX_BUDGETS_PER_PROJECT = 100;

/** One budget, from either table, in one shape. */
export interface BudgetRow {
  budgetId: string;
  projectId: string;
  scope: string;
  subjectUserId: string | null;
  limitUsd: string;
  period: string;
  action: string;
  targetModel: string | null;
  targetAgent: string | null;
  targetTrigger: string | null;
  targetSource: string | null;
  targetSessionId: string | null;
  targetKeyId: string | null;
  per: string | null;
  origin: string;
  declaredKey: string | null;
  createdBy: string | null;
  createdAt: Date;
}

/** A budget's definition as the API and kortix.yaml describe it. */
export interface BudgetDefinition {
  scope: 'project' | 'member';
  subjectUserId: string | null;
  limitUsd: number;
  period: Period;
  action: 'block' | 'warn';
  model: string | null;
  agent: string | null;
  trigger: string | null;
  source: string | null;
  sessionId: string | null;
  keyId: string | null;
  per: BudgetPer | null;
}

export class BudgetError extends Error {
  constructor(readonly status: 400 | 404 | 409, message: string, readonly code: string) {
    super(message);
  }
}

const DECLARED = 'This budget is declared in kortix.yaml. Change or remove it there.';

const clean = (value: string | null | undefined): string | null => {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  return trimmed ? trimmed : null;
};

/** Older API code can evaluate this budget: it may live in gateway_budgets. */
export function isLegacyShape(definition: BudgetDefinition, origin: 'runtime' | 'declared' = 'runtime'): boolean {
  return origin === 'runtime'
    && definition.per === null
    && (definition.period === 'day' || definition.period === 'week' || definition.period === 'month')
    && [definition.model, definition.agent, definition.trigger, definition.source, definition.sessionId, definition.keyId]
      .every((target) => target === null);
}

/** Normalize a definition: trimmed targets, the model as a wire id. Throws BudgetError on a contradiction. */
export function normalizeBudgetDefinition(input: BudgetDefinition): BudgetDefinition {
  const model = clean(input.model);
  const definition: BudgetDefinition = {
    ...input,
    subjectUserId: input.scope === 'member' ? clean(input.subjectUserId) : null,
    model: model ? toWireModel(model) : null,
    agent: clean(input.agent),
    trigger: clean(input.trigger),
    source: clean(input.source),
    sessionId: clean(input.sessionId),
    keyId: clean(input.keyId),
  };
  if (!(BUDGET_PERIODS as readonly string[]).includes(definition.period)) {
    throw new BudgetError(400, `period must be one of ${BUDGET_PERIODS.join(', ')}.`, 'invalid_budget');
  }
  if (definition.per !== null && !(BUDGET_PER as readonly string[]).includes(definition.per)) {
    throw new BudgetError(400, `per must be one of ${BUDGET_PER.join(', ')}.`, 'invalid_budget');
  }
  const error = budgetDefinitionError(definition);
  if (error) throw new BudgetError(400, error, 'invalid_budget');
  return definition;
}

/** A target that names a gateway key or a session must name one of this project. */
async function assertTargetsInProject(projectId: string, definition: BudgetDefinition): Promise<void> {
  if (definition.keyId) {
    const [key] = await db
      .select({ id: gatewayApiKeys.keyId })
      .from(gatewayApiKeys)
      .where(and(eq(gatewayApiKeys.keyId, definition.keyId), eq(gatewayApiKeys.projectId, projectId)))
      .limit(1)
      .catch(() => []);
    if (!key) throw new BudgetError(400, 'key_id names no gateway key of this workspace.', 'invalid_budget');
  }
  if (definition.sessionId) {
    const [session] = await db
      .select({ id: projectSessions.sessionId })
      .from(projectSessions)
      .where(and(eq(projectSessions.sessionId, definition.sessionId), eq(projectSessions.projectId, projectId)))
      .limit(1);
    if (!session) throw new BudgetError(400, 'session_id names no session of this workspace.', 'invalid_budget');
  }
}

function legacyColumns(definition: BudgetDefinition) {
  return {
    scope: definition.scope,
    subjectUserId: definition.subjectUserId,
    limitUsd: String(definition.limitUsd),
    period: definition.period as 'day' | 'week' | 'month',
    action: definition.action,
  };
}

function ruleColumns(definition: BudgetDefinition) {
  return {
    scope: definition.scope,
    subjectUserId: definition.subjectUserId,
    limitUsd: String(definition.limitUsd),
    period: definition.period,
    action: definition.action,
    targetModel: definition.model,
    targetAgent: definition.agent,
    targetTrigger: definition.trigger,
    targetSource: definition.source,
    targetSessionId: definition.sessionId,
    targetKeyId: definition.keyId,
    per: definition.per,
  };
}

/** The stored row as a definition. */
export function budgetDefinitionOf(row: BudgetRow): BudgetDefinition {
  const rule = budgetRuleFromRow(row);
  return {
    scope: rule.scope,
    subjectUserId: rule.subjectUserId,
    limitUsd: rule.limitUsd,
    period: rule.period,
    action: rule.action,
    model: rule.model,
    agent: rule.agent,
    trigger: rule.trigger,
    source: rule.source,
    sessionId: rule.sessionId,
    keyId: rule.keyId,
    per: rule.per,
  };
}

function fromLegacy(row: typeof gatewayBudgets.$inferSelect): BudgetRow {
  return {
    budgetId: row.budgetId,
    projectId: row.projectId,
    scope: row.scope,
    subjectUserId: row.subjectUserId,
    limitUsd: row.limitUsd,
    period: row.period,
    action: row.action,
    targetModel: null,
    targetAgent: null,
    targetTrigger: null,
    targetSource: null,
    targetSessionId: null,
    targetKeyId: null,
    per: null,
    origin: 'runtime',
    declaredKey: null,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
  };
}

/** Every budget of a project, both tables. `onlyFor`: a viewer who sees only budgets of no member or of themselves. */
export async function listBudgets(projectId: string, onlyFor: string | null = null): Promise<BudgetRow[]> {
  const visible = (column: typeof gatewayBudgets.subjectUserId | typeof gatewayBudgetRules.subjectUserId) =>
    onlyFor === null ? undefined : sql`(${column} is null or ${column} = ${onlyFor})`;
  const [legacy, rules] = await Promise.all([
    db.select().from(gatewayBudgets).where(and(eq(gatewayBudgets.projectId, projectId), visible(gatewayBudgets.subjectUserId))),
    db.select().from(gatewayBudgetRules).where(and(eq(gatewayBudgetRules.projectId, projectId), visible(gatewayBudgetRules.subjectUserId))),
  ]);
  return [...legacy.map(fromLegacy), ...(rules as BudgetRow[])]
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
}

async function assertRoom(projectId: string): Promise<void> {
  const [row] = await db.execute<{ n: number }>(sql`
    select (select count(*) from kortix.gateway_budgets where project_id = ${projectId})
         + (select count(*) from kortix.gateway_budget_rules where project_id = ${projectId}) as n`);
  if (Number(row?.n ?? 0) >= MAX_BUDGETS_PER_PROJECT) {
    throw new BudgetError(400, `A workspace has at most ${MAX_BUDGETS_PER_PROJECT} budgets.`, 'too_many_budgets');
  }
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Write `definition` as budget `budgetId` into the table its shape belongs to (the other table loses it). */
async function store(
  tx: Tx,
  projectId: string,
  budgetId: string | null,
  definition: BudgetDefinition,
  meta: { createdBy: string | null; createdAt?: Date },
): Promise<string> {
  if (budgetId) {
    await tx.delete(gatewayBudgets).where(and(eq(gatewayBudgets.budgetId, budgetId), eq(gatewayBudgets.projectId, projectId)));
    await tx.delete(gatewayBudgetRules).where(and(eq(gatewayBudgetRules.budgetId, budgetId), eq(gatewayBudgetRules.projectId, projectId)));
  }
  const keep = { ...(budgetId ? { budgetId } : {}), ...(meta.createdAt ? { createdAt: meta.createdAt } : {}), updatedAt: new Date() };
  if (isLegacyShape(definition)) {
    const [row] = await tx
      .insert(gatewayBudgets)
      .values({ projectId, ...legacyColumns(definition), createdBy: meta.createdBy, ...keep })
      .returning({ budgetId: gatewayBudgets.budgetId });
    return row!.budgetId;
  }
  const [row] = await tx
    .insert(gatewayBudgetRules)
    .values({ projectId, ...ruleColumns(definition), createdBy: meta.createdBy, ...keep })
    .returning({ budgetId: gatewayBudgetRules.budgetId });
  return row!.budgetId;
}

/** Create a runtime budget. */
export async function createBudget(projectId: string, input: BudgetDefinition, createdBy: string): Promise<string> {
  const definition = normalizeBudgetDefinition(input);
  await assertTargetsInProject(projectId, definition);
  await assertRoom(projectId);
  return db.transaction((tx) => store(tx, projectId, null, definition, { createdBy }));
}

async function findBudget(projectId: string, budgetId: string): Promise<BudgetRow | null> {
  const [legacy] = await db
    .select()
    .from(gatewayBudgets)
    .where(and(eq(gatewayBudgets.budgetId, budgetId), eq(gatewayBudgets.projectId, projectId)))
    .limit(1);
  if (legacy) return fromLegacy(legacy);
  const [rule] = await db
    .select()
    .from(gatewayBudgetRules)
    .where(and(eq(gatewayBudgetRules.budgetId, budgetId), eq(gatewayBudgetRules.projectId, projectId)))
    .limit(1);
  return (rule as BudgetRow | undefined) ?? null;
}

async function runtimeBudget(projectId: string, budgetId: string): Promise<BudgetRow> {
  const row = await findBudget(projectId, budgetId);
  if (!row) throw new BudgetError(404, 'Budget not found.', 'budget_not_found');
  if (row.origin === 'declared') throw new BudgetError(409, DECLARED, 'budget_declared');
  return row;
}

/** Change fields of one runtime budget. `patch` keys that are undefined keep their stored value. */
export async function updateBudget(projectId: string, budgetId: string, patch: Partial<BudgetDefinition>): Promise<void> {
  const row = await runtimeBudget(projectId, budgetId);
  const merged = { ...budgetDefinitionOf(row) } as BudgetDefinition;
  for (const [key, value] of Object.entries(patch) as Array<[keyof BudgetDefinition, unknown]>) {
    if (value !== undefined) (merged as unknown as Record<string, unknown>)[key] = value;
  }
  const definition = normalizeBudgetDefinition(merged);
  await assertTargetsInProject(projectId, definition);
  await db.transaction((tx) => store(tx, projectId, budgetId, definition, { createdBy: row.createdBy, createdAt: row.createdAt }));
}

/** Same scope, member, targets and `per`: the identity a PUT without an id matches (the period is not part of it). */
function sameSignature(row: BudgetRow, definition: BudgetDefinition): boolean {
  const stored = budgetDefinitionOf(row);
  return stored.scope === definition.scope
    && stored.subjectUserId === definition.subjectUserId
    && stored.model === definition.model
    && stored.agent === definition.agent
    && stored.trigger === definition.trigger
    && stored.source === definition.source
    && stored.sessionId === definition.sessionId
    && stored.keyId === definition.keyId
    && stored.per === definition.per;
}

/**
 * The PUT without a budget id (the original contract): update the runtime
 * budget with the same scope, member, targets and `per`, else create one. The
 * period is not part of the match, as before targets existed. A declared
 * budget with that identity answers 409: kortix.yaml owns it.
 */
export async function upsertBudget(projectId: string, input: BudgetDefinition, createdBy: string): Promise<string> {
  const definition = normalizeBudgetDefinition(input);
  const matches = (await listBudgets(projectId)).filter((row) => sameSignature(row, definition));
  const runtime = matches.find((row) => row.origin !== 'declared');
  if (!runtime && matches.length) throw new BudgetError(409, DECLARED, 'budget_declared');
  if (!runtime) return createBudget(projectId, definition, createdBy);
  await assertTargetsInProject(projectId, definition);
  await db.transaction((tx) => store(tx, projectId, runtime.budgetId, definition, { createdBy: runtime.createdBy, createdAt: runtime.createdAt }));
  return runtime.budgetId;
}

/** Delete one runtime budget. */
export async function deleteBudget(projectId: string, budgetId: string): Promise<void> {
  await runtimeBudget(projectId, budgetId);
  await db.delete(gatewayBudgets).where(and(eq(gatewayBudgets.budgetId, budgetId), eq(gatewayBudgets.projectId, projectId)));
  await db.delete(gatewayBudgetRules).where(and(eq(gatewayBudgetRules.budgetId, budgetId), eq(gatewayBudgetRules.projectId, projectId)));
}

/** A kortix.yaml budget: its identity in the file and its definition. */
export interface DeclaredBudget {
  key: string;
  definition: BudgetDefinition;
}

/**
 * Make the project's declared budgets exactly `declared`: upsert each by its
 * key (an existing one keeps its id, and so its alert history; the unique
 * index on (project_id, declared_key) makes two concurrent syncs converge on
 * one row), delete the ones the file no longer has. Runtime budgets are
 * untouched. One transaction. Returns the counts.
 */
export async function reconcileDeclaredBudgets(
  projectId: string,
  declared: readonly DeclaredBudget[],
): Promise<{ upserted: number; deleted: number }> {
  return db.transaction(async (tx) => {
    const r = gatewayBudgetRules;
    for (const { key, definition } of declared) {
      const columns = ruleColumns(definition);
      await tx
        .insert(r)
        .values({ projectId, ...columns, origin: 'declared', declaredKey: key })
        .onConflictDoUpdate({
          target: [r.projectId, r.declaredKey],
          targetWhere: sql`${r.declaredKey} is not null`,
          set: { ...columns, origin: 'declared', updatedAt: new Date() },
        });
    }
    const keys = declared.map((entry) => entry.key);
    const stale = await tx
      .delete(r)
      .where(and(
        eq(r.projectId, projectId),
        eq(r.origin, 'declared'),
        keys.length ? sql`${r.declaredKey} not in (${sql.join(keys.map((k) => sql`${k}`), sql`, `)})` : undefined,
      ))
      .returning({ id: r.budgetId });
    return { upserted: declared.length, deleted: stale.length };
  });
}

