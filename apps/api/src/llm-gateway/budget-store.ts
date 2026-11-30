import { and, eq, inArray, sql } from 'drizzle-orm';
import { gatewayApiKeys, gatewayBudgets, projectSessions } from '@kortix/db';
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

// Reads and writes of gateway_budgets for the REST routes and the kortix.yaml
// sync. Declared budgets (origin 'declared') change only through kortix.yaml.

export const MAX_BUDGETS_PER_PROJECT = 100;
export type BudgetRow = typeof gatewayBudgets.$inferSelect;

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

const clean = (value: string | null | undefined): string | null => {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  return trimmed ? trimmed : null;
};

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

function columns(definition: BudgetDefinition) {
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

const isNull = (column: Parameters<typeof eq>[0], value: string | null) =>
  value === null ? sql`${column} is null` : eq(column, value);

/** A project's budgets. `onlyFor`: a viewer who sees only budgets of no member or of themselves. */
export async function listBudgets(projectId: string, onlyFor: string | null = null): Promise<BudgetRow[]> {
  return db
    .select()
    .from(gatewayBudgets)
    .where(
      and(
        eq(gatewayBudgets.projectId, projectId),
        onlyFor === null
          ? undefined
          : sql`(${gatewayBudgets.subjectUserId} is null or ${gatewayBudgets.subjectUserId} = ${onlyFor})`,
      ),
    )
    .orderBy(gatewayBudgets.createdAt);
}

async function assertRoom(projectId: string): Promise<void> {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(gatewayBudgets)
    .where(eq(gatewayBudgets.projectId, projectId));
  if ((row?.n ?? 0) >= MAX_BUDGETS_PER_PROJECT) {
    throw new BudgetError(400, `A workspace has at most ${MAX_BUDGETS_PER_PROJECT} budgets.`, 'too_many_budgets');
  }
}

/** Create a runtime budget. */
export async function createBudget(projectId: string, input: BudgetDefinition, createdBy: string): Promise<string> {
  const definition = normalizeBudgetDefinition(input);
  await assertTargetsInProject(projectId, definition);
  await assertRoom(projectId);
  const [row] = await db
    .insert(gatewayBudgets)
    .values({ projectId, ...columns(definition), createdBy })
    .returning({ budgetId: gatewayBudgets.budgetId });
  return row!.budgetId;
}

async function runtimeBudget(projectId: string, budgetId: string): Promise<BudgetRow> {
  const [row] = await db
    .select()
    .from(gatewayBudgets)
    .where(and(eq(gatewayBudgets.budgetId, budgetId), eq(gatewayBudgets.projectId, projectId)))
    .limit(1);
  if (!row) throw new BudgetError(404, 'Budget not found.', 'budget_not_found');
  if (row.origin === 'declared') {
    throw new BudgetError(409, 'This budget is declared in kortix.yaml. Change or remove it there.', 'budget_declared');
  }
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
  await db
    .update(gatewayBudgets)
    .set({ ...columns(definition), updatedAt: new Date() })
    .where(eq(gatewayBudgets.budgetId, budgetId));
}

/**
 * The PUT without a budget id (the original contract): update the runtime
 * budget with the same scope, member, targets and `per`, else create one. The
 * period is not part of the match, as before targets existed.
 */
export async function upsertBudget(projectId: string, input: BudgetDefinition, createdBy: string): Promise<string> {
  const definition = normalizeBudgetDefinition(input);
  const b = gatewayBudgets;
  const [existing] = await db
    .select({ id: b.budgetId })
    .from(b)
    .where(
      and(
        eq(b.projectId, projectId),
        eq(b.origin, 'runtime'),
        eq(b.scope, definition.scope),
        isNull(b.subjectUserId, definition.subjectUserId),
        isNull(b.targetModel, definition.model),
        isNull(b.targetAgent, definition.agent),
        isNull(b.targetTrigger, definition.trigger),
        isNull(b.targetSource, definition.source),
        isNull(b.targetSessionId, definition.sessionId),
        isNull(b.targetKeyId, definition.keyId),
        isNull(b.per, definition.per),
      ),
    )
    .limit(1);
  if (!existing) return createBudget(projectId, definition, createdBy);
  await assertTargetsInProject(projectId, definition);
  await db
    .update(b)
    .set({ ...columns(definition), updatedAt: new Date() })
    .where(eq(b.budgetId, existing.id));
  return existing.id;
}

/** Delete one runtime budget. */
export async function deleteBudget(projectId: string, budgetId: string): Promise<void> {
  await runtimeBudget(projectId, budgetId);
  await db.delete(gatewayBudgets).where(and(eq(gatewayBudgets.budgetId, budgetId), eq(gatewayBudgets.projectId, projectId)));
}

/** A kortix.yaml budget: its identity in the file and its definition. */
export interface DeclaredBudget {
  key: string;
  definition: BudgetDefinition;
}

/**
 * Make the project's declared budgets exactly `declared`: update the ones
 * whose key stays (their id, and so their alert history, stays too), insert
 * the new ones, delete the ones the file no longer has. Runtime budgets are
 * untouched. One transaction. Returns the counts.
 */
export async function reconcileDeclaredBudgets(
  projectId: string,
  declared: readonly DeclaredBudget[],
): Promise<{ inserted: number; updated: number; deleted: number }> {
  return db.transaction(async (tx) => {
    const b = gatewayBudgets;
    const existing = await tx
      .select({ id: b.budgetId, key: b.declaredKey })
      .from(b)
      .where(and(eq(b.projectId, projectId), eq(b.origin, 'declared')));
    const byKey = new Map(existing.map((row) => [row.key ?? '', row.id]));
    const keep = new Set<string>();
    let inserted = 0;
    let updated = 0;
    for (const { key, definition } of declared) {
      const id = byKey.get(key);
      if (id) {
        keep.add(id);
        await tx.update(b).set({ ...columns(definition), updatedAt: new Date() }).where(eq(b.budgetId, id));
        updated += 1;
      } else {
        await tx.insert(b).values({ projectId, ...columns(definition), origin: 'declared', declaredKey: key });
        inserted += 1;
      }
    }
    const stale = existing.filter((row) => !keep.has(row.id)).map((row) => row.id);
    if (stale.length) await tx.delete(b).where(inArray(b.budgetId, stale));
    return { inserted, updated, deleted: stale.length };
  });
}
