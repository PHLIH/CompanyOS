/**
 * Managed models the platform never picks by itself: not as the default, the
 * image model, a retired id's successor or a fallback. A person, an agent's
 * `model`, a workspace default or `LLM_GATEWAY_DEFAULT_MODEL` must name one.
 * Kimi is the most expensive managed model, and as Platinum's first-listed
 * model it was every workspace's default until 2026-11-30. No imports: the
 * routing policy reads it without the API config.
 */
const EXPLICIT_ONLY_MANAGED = /^(kortix\/)?kimi-/;

export function isExplicitOnlyManagedModelId(id: string): boolean {
  return EXPLICIT_ONLY_MANAGED.test(id);
}
