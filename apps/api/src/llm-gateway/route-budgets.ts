import type { AuthedPrincipal, ModelRoutePlan } from '@kortix/llm-gateway';
import { logger } from '../lib/logger';
import { checkBudget, projectHasModelBudgets } from './budgets';

export interface RouteBudgetVerdict {
  route: ModelRoutePlan;
  /** A block budget that names the routed model is used up: the refusal text. */
  refusal?: string;
}

/**
 * The route step of the budget check: the block budgets that name a model
 * (`model` target or `per: model`) are decided once the route names the model.
 * The routed model's exhausted budget refuses the request; a fallback model
 * whose budget is used up leaves the chain, so a failover cannot spend past
 * it. A project without such a budget pays one memoized read and no query.
 */
export async function applyModelBudgets(
  principal: AuthedPrincipal,
  route: ModelRoutePlan,
  options: { reserve?: boolean } = {},
): Promise<RouteBudgetVerdict> {
  if (!principal.projectId || !(await projectHasModelBudgets(principal.projectId))) return { route };
  const primary = await checkBudget(principal, 'block', { phase: 'model', model: route.primaryModel, reserve: options.reserve });
  if (primary.crossings?.length) {
    const projectId = principal.projectId;
    void import('./budget-alerts')
      .then((alerts) => alerts.alertBudgetCrossings(projectId, primary.crossings ?? []))
      .catch((err) => logger.warn('[gateway] budget alert failed', { projectId, error: err instanceof Error ? err.message : String(err) }));
  }
  if (primary.exceeded) return { route, refusal: primary.message ?? 'Budget exceeded' };
  if (!route.fallbackModels?.length) return { route };
  const fallbacks = await Promise.all(
    route.fallbackModels.map(async (model) => ({
      model,
      open: !(await checkBudget(principal, 'block', { phase: 'model', model, reserve: false })).exceeded,
    })),
  );
  return { route: { ...route, fallbackModels: fallbacks.filter((f) => f.open).map((f) => f.model) } };
}
