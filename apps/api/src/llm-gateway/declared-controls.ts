import { declaredAllowedModels, declaredGatewayBudgets } from '@kortix/manifest-schema';
import { CREDITS_PER_DOLLAR } from '@kortix/shared';
import { getProjectRoutingPolicy, setProjectAllowedModels } from '../repositories/project-routing-policies';
import { getAccountModelDefaults } from '../repositories/model-preferences';
import { BudgetError, type DeclaredBudget, MAX_BUDGETS_PER_PROJECT, normalizeBudgetDefinition, reconcileDeclaredBudgets } from './budget-store';
import { isModelAllowed, normalizeAllowedModels } from './routing/allowed-models';

export interface DeclaredControlsError {
  slug: string;
  error: string;
}

/**
 * Apply the gateway spend controls kortix.yaml declares, on every repository
 * sync (connectors/sync.ts, next to the declared triggers and policies):
 *
 * - `budgets:` and the `budget:` shorthand on agents and triggers become the
 *   project's declared budgets (origin 'declared', read-only through the API).
 *   An entry that leaves the file leaves the table; a budget whose identity
 *   stays keeps its id, and so its alert history.
 * - `models.allowed` becomes the routing policy's allowed models, marked
 *   declared. Removing the key returns the list to the API (every model).
 *
 * `manifest` is the manifest body (`runtimeManifest(...).raw`). The validator
 * reports an invalid entry; `declaredGatewayBudgets` skips it. Returns the
 * sync errors.
 */
export async function reconcileDeclaredGatewayControls(
  projectId: string,
  accountId: string,
  manifest: unknown,
  issues: ReadonlyArray<{ path: string; message: string; severity?: string }> = [],
): Promise<DeclaredControlsError[]> {
  const errors: DeclaredControlsError[] = [];
  const failed = (pattern: RegExp) => issues.filter((issue) => issue.severity !== 'warning' && pattern.test(issue.path));
  const budgetIssues = failed(BUDGET_PATH);
  const modelIssues = failed(/^models\b/);
  // Fail closed: an invalid budget anywhere in the file (or `budgets` that is
  // not a list) keeps every budget applied before, so a typo never uncaps spend.
  if (budgetIssues.length) {
    errors.push({ slug: '(budgets)', error: `${issueText(budgetIssues)} The budgets kortix.yaml applied before stay until this is fixed.` });
  } else {
    errors.push(...(await reconcileBudgets(projectId, manifest)));
  }
  if (modelIssues.length) {
    errors.push({ slug: '(models)', error: `${issueText(modelIssues)} The allowed models applied before stay until this is fixed.` });
  } else {
    errors.push(...(await reconcileAllowedModels(projectId, accountId, manifest)));
  }
  return errors;
}

/** Validator issue paths of a budget: `budgets`, and the `budget` shorthand of an agent or a trigger. */
const BUDGET_PATH = /^budgets\b|^agents\.[^.]+\.budget\b|^triggers\[\d+\]\.budget\b/;

const issueText = (issues: ReadonlyArray<{ path: string; message: string }>) =>
  `kortix.yaml ${issues.slice(0, 3).map((issue) => `${issue.path}: ${issue.message.replace(/\.$/, '')}`).join('; ')}${issues.length > 3 ? `; +${issues.length - 3} more` : ''}.`;

async function reconcileBudgets(projectId: string, manifest: unknown): Promise<DeclaredControlsError[]> {
  const errors: DeclaredControlsError[] = [];
  const declared: DeclaredBudget[] = [];
  for (const entry of declaredGatewayBudgets(manifest)) {
    try {
      declared.push({
        key: entry.key,
        definition: normalizeBudgetDefinition({
          scope: 'project',
          subjectUserId: null,
          limitUsd: entry.credits / CREDITS_PER_DOLLAR,
          period: entry.period,
          action: entry.action,
          model: entry.model,
          agent: entry.agent,
          trigger: entry.trigger,
          source: entry.source,
          sessionId: null,
          keyId: null,
          per: entry.per,
        }),
      });
    } catch (err) {
      if (!(err instanceof BudgetError)) throw err;
      errors.push({ slug: '(budgets)', error: `${entry.key}: ${err.message}` });
    }
  }
  if (declared.length > MAX_BUDGETS_PER_PROJECT) {
    errors.push({ slug: '(budgets)', error: `kortix.yaml declares ${declared.length} budgets; the first ${MAX_BUDGETS_PER_PROJECT} apply.` });
  }
  if (errors.length) {
    // An entry the API refuses keeps the applied budgets too.
    return [...errors, { slug: '(budgets)', error: 'The budgets kortix.yaml applied before stay until this is fixed.' }];
  }
  await reconcileDeclaredBudgets(projectId, declared.slice(0, MAX_BUDGETS_PER_PROJECT));
  return errors;
}

async function reconcileAllowedModels(projectId: string, accountId: string, manifest: unknown): Promise<DeclaredControlsError[]> {
  const errors: DeclaredControlsError[] = [];
  const allowed = declaredAllowedModels(manifest);
  const stored = await getProjectRoutingPolicy(projectId);
  if (allowed) {
    const list = normalizeAllowedModels(allowed);
    const same = JSON.stringify(stored?.allowedModels ?? null) === JSON.stringify(list);
    if (!same || !stored?.allowedModelsDeclared) {
      await setProjectAllowedModels({ projectId, updatedBy: null, allowedModels: list, declared: true });
    }
    // The file wins, but a routing setting it shuts out is worth a line.
    const defaults = await getAccountModelDefaults(accountId, projectId);
    const used = [
      defaults.projects[projectId] ?? null,
      stored?.visionModel ?? null,
      ...(stored?.defaultFallback?.models ?? []),
      ...(stored?.rules ?? []).flatMap((rule) => [rule.model, ...rule.fallbackModels]),
    ].filter((model): model is string => !!model);
    const outside = [...new Set(used.filter((model) => !isModelAllowed(list, model)))];
    if (outside.length) {
      errors.push({
        slug: '(models)',
        error: `models.allowed does not name ${outside.join(', ')}, which the routing settings use. The gateway refuses them.`,
      });
    }
  } else if (stored?.allowedModelsDeclared) {
    await setProjectAllowedModels({ projectId, updatedBy: null, allowedModels: null, declared: false });
  }
  return errors;
}
