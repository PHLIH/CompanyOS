import type { ModelRouteInput } from '@kortix/llm-gateway';
import { GatewayResolutionError } from '@kortix/llm-gateway';
import { BillingGateError } from '../billing/services/billing-gate';
import { logger } from '../lib/logger';
import { assertLlmBillingActive, authorizeRequest } from './hooks';
import { resolveCandidates } from './resolution/resolve-candidates';
import { resolveGatewayRoute } from './routing';
import { releaseBudgetReservation } from './budgets';
import { applyModelBudgets } from './route-budgets';
import { getProjectRoutingPolicy } from '../repositories/project-routing-policies';
import { getProjectGatewayResolution } from '../repositories/project-model-access';
import { withRequestMemo } from '../shared/request-memo';

export function resolutionErrorBody(err: GatewayResolutionError) {
  return { code: err.code, message: err.message, suggestion: err.suggestion, retryAfterSeconds: err.retryAfterSeconds, restSeconds: err.restSeconds };
}

/**
 * The wallet admission for a Kortix-billed request the gateway already
 * resolved (`simple-handler.ts` gates admitCharge on billingMode), so the
 * wallet floor applies to every account here. An active verdict DEBITS the
 * admission hold; the caller must return `holdUsd` to the gateway.
 *
 * Only a `BillingGateError` is a refusal. Any other error (a wallet fault, a
 * timeout) is thrown: `/billing` answers 5xx and `/admit` leaves billing to the
 * gateway, which answers a retryable 503. It used to become
 * `subscription_required`, and funded accounts read "Out of credits" (prod
 * 2026-11-12).
 */
export async function billingVerdict(accountId: string) {
  try {
    const result = await assertLlmBillingActive(accountId, { creditsRequest: true });
    return { active: true as const, holdUsd: result?.holdUsd };
  } catch (err) {
    if (!(err instanceof BillingGateError)) throw err;
    return { active: false as const, reason: err.reason, message: err.message };
  }
}

/**
 * /authorize + /resolve-route + /resolve-upstream for the routed model +
 * /billing when that model is Kortix-billed, in one call. Each answer has the
 * shape of its own route. A step that fails unexpectedly is left out, and the
 * gateway calls its own route for it, so error handling stays the same. The
 * billing step runs last, so no step after the debit can fail.
 */
export function admitGatewayRequest(token: unknown, input: unknown) {
  return withRequestMemo(() => admit(token, input));
}

async function admit(token: unknown, input: unknown) {
  if (typeof token !== 'string' || !token) {
    return { admission: { ok: false as const, status: 401, errorCode: 'invalid_token', message: 'Invalid token' } };
  }
  // Per-step milliseconds, returned to the gateway for its trace (never to a caller).
  const timing: Record<string, number> = {};
  const started = performance.now();
  let at = started;
  const step = (name: string) => {
    const now = performance.now();
    timing[name] = Math.round(now - at);
    at = now;
  };
  const done = <T extends object>(body: T) => {
    timing.total = Math.round(performance.now() - started);
    return { ...body, timing };
  };
  const admission = await authorizeRequest(token, {
    deferBilling: true,
    timing,
    skipDefault: true,
    // Start the project's routing and resolution reads while the tier and the
    // budget resolve; the route and resolve steps below reuse them (request memo).
    onPrincipal: ({ projectId }) => {
      if (!projectId) return;
      void getProjectRoutingPolicy(projectId).catch(() => {});
      void getProjectGatewayResolution(projectId).catch(() => {});
    },
  });
  step('authorize');
  if (!admission.ok) return done({ admission });
  const { principal } = admission;
  const routeInput = input as ModelRouteInput;
  let route;
  try {
    route = await resolveGatewayRoute(principal, routeInput);
    // The budgets that name a model are decided now that the route names it.
    const budgets = await applyModelBudgets(principal, route);
    if (budgets.refusal) {
      // Return what the admission step reserved: this request never runs.
      releaseBudgetReservation(principal.projectId, principal.userId, principal.sessionId);
      return done({
        admission: { ok: false as const, status: 402, errorCode: 'budget_exceeded', message: budgets.refusal, principal },
      });
    }
    route = budgets.route;
    step('route');
  } catch (err) {
    // A refused image route is the request's answer, not a failed step.
    if (err instanceof GatewayResolutionError) {
      return done({ admission, route: null, candidates: [], resolutionError: resolutionErrorBody(err) });
    }
    logger.warn('[gateway-internal] admit: route left to the gateway', { error: err instanceof Error ? err.message : String(err) });
    return done({ admission });
  }
  const model = route?.primaryModel || routeInput?.requestedModel || '';
  try {
    const candidates = await resolveCandidates(principal, model);
    step('resolve');
    const billing = candidates[0] && candidates[0].billingMode !== 'none'
      ? await billingVerdict(principal.accountId)
      : undefined;
    if (billing) step('billing');
    return done({ admission, route, candidates, ...(billing ? { billing } : {}) });
  } catch (err) {
    if (err instanceof GatewayResolutionError) {
      return done({ admission, route, candidates: [], resolutionError: resolutionErrorBody(err) });
    }
    logger.warn('[gateway-internal] admit: resolution and billing left to the gateway', { error: err instanceof Error ? err.message : String(err) });
    return done({ admission, route });
  }
}
