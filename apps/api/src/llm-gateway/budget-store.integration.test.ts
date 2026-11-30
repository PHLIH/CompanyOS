// Where budgets live and how kortix.yaml applies them, against PostgreSQL:
// a budget older API code cannot evaluate never enters gateway_budgets (the
// only table that code reads), a change of shape moves a budget and keeps its
// id, a declared budget answers 409, concurrent syncs converge on one row, an
// invalid file keeps the applied budgets, and an absent file removes them.
import { afterAll, describe, expect, test } from 'bun:test';
import { gatewayBudgetRules, gatewayBudgets } from '@kortix/db';
import { eq } from 'drizzle-orm';

const confirmed = Boolean(
  process.env.TEST_DATABASE_URL &&
    process.env.KORTIX_TEST_DB_CONFIRM === 'I_UNDERSTAND_THIS_DELETES_TEST_DATA' &&
    process.env.INTERNAL_KORTIX_ENV !== 'prod',
);
const withDb = confirmed ? describe : describe.skip;

const { db } = await import('../shared/db');
const { seedProject, removeSeeded } = await import('../__tests__/helpers/integration-fixtures');
const store = await import('./budget-store');
const { reconcileDeclaredGatewayControls } = await import('./declared-controls');

type Project = Awaited<ReturnType<typeof seedProject>>;
const plain = (over: Partial<import('./budget-store').BudgetDefinition> = {}): import('./budget-store').BudgetDefinition => ({
  scope: 'project', subjectUserId: null, limitUsd: 5, period: 'month', action: 'block',
  model: null, agent: null, trigger: null, source: null, sessionId: null, keyId: null, per: null, ...over,
});
const USER = '00000000-0000-4000-a000-0000000000aa';

withDb('gateway budget storage', () => {
  const seeded: Project[] = [];
  afterAll(() => removeSeeded(seeded));
  const fresh = async (label: string) => {
    const project = await seedProject(label);
    seeded.push(project);
    return project.project_id;
  };
  const legacyIds = async (projectId: string) =>
    (await db.select({ id: gatewayBudgets.budgetId }).from(gatewayBudgets).where(eq(gatewayBudgets.projectId, projectId))).map((r) => r.id);
  const ruleIds = async (projectId: string) =>
    (await db.select({ id: gatewayBudgetRules.budgetId }).from(gatewayBudgetRules).where(eq(gatewayBudgetRules.projectId, projectId))).map((r) => r.id);

  test('only a plain day/week/month budget enters gateway_budgets; a change of shape moves it and keeps its id', async () => {
    const projectId = await fresh('store-shape');
    const workspace = await store.createBudget(projectId, plain(), USER);
    const agent = await store.createBudget(projectId, plain({ agent: 'newsletter' }), USER);
    const hourly = await store.createBudget(projectId, plain({ period: 'hour' }), USER);
    const each = await store.createBudget(projectId, plain({ per: 'session', period: 'total' }), USER);
    expect(await legacyIds(projectId)).toEqual([workspace]);
    expect((await ruleIds(projectId)).sort()).toEqual([agent, hourly, each].sort());

    await store.updateBudget(projectId, workspace, { model: 'kortix/kimi-k3.1-pro' });
    expect(await legacyIds(projectId)).toEqual([]);
    expect(await ruleIds(projectId)).toContain(workspace);
    await store.updateBudget(projectId, workspace, { model: null });
    expect(await legacyIds(projectId)).toEqual([workspace]);
    expect((await store.listBudgets(projectId)).map((b) => b.budgetId)).toEqual([workspace, agent, hourly, each]);
  });

  test('a PUT without an id never duplicates a declared budget: it answers 409', async () => {
    const projectId = await fresh('store-declared');
    await store.reconcileDeclaredBudgets(projectId, [{ key: 'agent=newsletter;period=day;action=block', definition: plain({ agent: 'newsletter', period: 'day' }) }]);
    await expect(store.upsertBudget(projectId, plain({ agent: 'newsletter', limitUsd: 99 }), USER))
      .rejects.toMatchObject({ status: 409, code: 'budget_declared' });
    expect((await store.listBudgets(projectId)).length).toBe(1);
  });

  test('two concurrent syncs of the same file leave one row per declared budget', async () => {
    const projectId = await fresh('store-concurrent');
    const declared = [
      { key: 'agent=a;period=day;action=block', definition: plain({ agent: 'a', period: 'day' }) },
      { key: 'model=m;period=hour;action=warn', definition: plain({ model: 'm', period: 'hour', action: 'warn' }) },
    ];
    const results = await Promise.allSettled(Array.from({ length: 4 }, () => store.reconcileDeclaredBudgets(projectId, declared)));
    expect(results.some((r) => r.status === 'fulfilled')).toBe(true);
    const rows = await store.listBudgets(projectId);
    expect(rows.map((r) => r.declaredKey).sort()).toEqual(declared.map((d) => d.key).sort());
  });

  test('an invalid budget or models entry keeps what the file applied; an absent file removes it', async () => {
    const projectId = await fresh('store-fail-closed');
    const accountId = seeded.at(-1)!.account_id;
    const good = { budgets: [{ credits: 2000, period: 'day', agent: 'newsletter' }], models: { allowed: ['kimi-k3.1-pro'] } };
    expect(await reconcileDeclaredGatewayControls(projectId, accountId, good)).toEqual([]);
    const applied = await store.listBudgets(projectId);
    expect(applied.length).toBe(1);

    // The validator reported both sections: nothing changes.
    const errors = await reconcileDeclaredGatewayControls(projectId, accountId, { budgets: { credits: 1 }, models: { allowed: [] } }, [
      { path: 'budgets', message: '`budgets` must be a list of budgets, each with `credits`.', severity: 'error' },
      { path: 'models.allowed', message: '`models.allowed` must be a non-empty list of model ids.', severity: 'error' },
    ]);
    expect(errors.map((e) => e.slug)).toEqual(['(budgets)', '(models)']);
    expect(errors[0]!.error).toContain('The budgets kortix.yaml applied before stay until this is fixed.');
    expect((await store.listBudgets(projectId)).map((b) => b.budgetId)).toEqual(applied.map((b) => b.budgetId));
    const { getProjectRoutingPolicy } = await import('../repositories/project-routing-policies');
    expect((await getProjectRoutingPolicy(projectId))?.allowedModels).toEqual(['kimi-k3.1-pro']);

    // A shorthand error counts too.
    await reconcileDeclaredGatewayControls(projectId, accountId, {}, [
      { path: 'agents.newsletter.budget.credits', message: '`credits` must be a number above 0.', severity: 'error' },
    ]);
    expect((await store.listBudgets(projectId)).length).toBe(1);

    // The file is gone: it declares nothing.
    expect(await reconcileDeclaredGatewayControls(projectId, accountId, {})).toEqual([]);
    expect(await store.listBudgets(projectId)).toEqual([]);
    expect((await getProjectRoutingPolicy(projectId))?.allowedModels ?? null).toBeNull();
  });
});
