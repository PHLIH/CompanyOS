import { GatewayResolutionError } from '@kortix/llm-gateway';
import { toWireModel } from '../resolution/effective';

// A project's allowed models (project_llm_routing_policies.allowed_models):
// null = every model; a list = the only models the gateway serves. Compared
// as wire ids, so `kortix/<id>` and `<id>` (and a legacy alias of a managed
// model) are the same model. Unlike model enablement (model-enablement.ts,
// display-only) this is enforced: resolve-candidates.ts refuses any other
// model, and the route drops it from fallback chains.

export const MAX_ALLOWED_MODELS = 200;

export function normalizeAllowedModels(models: readonly string[]): string[] {
  return [...new Set(models.map((model) => toWireModel(model.trim())).filter(Boolean))];
}

export function isModelAllowed(allowed: readonly string[] | null | undefined, model: string): boolean {
  if (!allowed) return true;
  const wire = toWireModel(model);
  return allowed.some((entry) => toWireModel(entry) === wire);
}

/** The models of `models` that `allowed` admits, in order. */
export function allowedOnly(allowed: readonly string[] | null | undefined, models: readonly string[]): string[] {
  return allowed ? models.filter((model) => isModelAllowed(allowed, model)) : [...models];
}

const shown = (allowed: readonly string[]) =>
  allowed.length > 8 ? `${allowed.slice(0, 8).join(', ')} and ${allowed.length - 8} more` : allowed.join(', ');

/** The refusal of a model outside the allowed list: names the model and the allowed ones. */
export function modelNotAllowedError(model: string, allowed: readonly string[]): GatewayResolutionError {
  return new GatewayResolutionError(
    'model_not_allowed',
    allowed.length
      ? `Model "${toWireModel(model)}" is not allowed in this workspace. Allowed models: ${shown(allowed)}.`
      : `Model "${toWireModel(model)}" is not allowed in this workspace. No model is allowed.`,
    'Choose an allowed model, or ask a workspace manager to change the allowed models under Models > Routing.',
  );
}
