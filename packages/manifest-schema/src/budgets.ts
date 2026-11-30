/**
 * Spend controls in kortix.yaml: gateway budgets and the allowed models.
 *
 *   models:
 *     allowed: [kimi-k3.1-pro, deepseek-v4.1-flash]   # absent: every model
 *   budgets:
 *     - credits: 50000            # required, above 0
 *       period: month             # hour | day | week | month | total (default month)
 *       action: block             # block | warn (default block)
 *       model: kimi-k3.1-pro      # targets, all optional, ANDed
 *       agent: newsletter
 *       trigger: daily-digest
 *       source: trigger
 *       per: session              # each value separately: member | session | agent | trigger | model
 *   agents:
 *     newsletter:
 *       budget: { credits: 2000, period: day }          # targets this agent
 *   triggers:
 *     - slug: daily-digest
 *       budget: { credits: 500, period: day, per: session }   # targets this trigger
 *
 * The file has no member, session or gateway-key target: those are runtime ids
 * (the API, the CLI and the web app set them). A declared budget is read-only
 * outside the file: the API sync (`declaredGatewayBudgets`) writes one row per
 * entry and removes the rows of entries the file no longer has.
 */

import { BUILTIN_AGENTS, LEGACY_MY_KORTIX_AGENT_NAME } from '@kortix/shared/my-kortix-agent';
import { BUDGET_ACTIONS, BUDGET_PER, BUDGET_PERIODS, BUDGET_SOURCES, MAX_ALLOWED_MODELS, MAX_BUDGETS_PER_WORKSPACE, RUNTIME_BUILTIN_AGENTS, SLUG_RE } from './constants';
import { didYouMean, isTable, type ManifestIssue } from './index';
import { normalizeTriggerList } from './trigger-shape';

export { BUDGET_ACTIONS, BUDGET_PER, BUDGET_PERIODS, BUDGET_SOURCES, MAX_ALLOWED_MODELS, MAX_BUDGETS_PER_WORKSPACE };
export type BudgetPeriod = (typeof BUDGET_PERIODS)[number];
export type BudgetAction = (typeof BUDGET_ACTIONS)[number];
export type BudgetSource = (typeof BUDGET_SOURCES)[number];
export type BudgetPer = (typeof BUDGET_PER)[number];
/** The targets a kortix.yaml budget may fix. */
const BUDGET_TARGETS = ['model', 'agent', 'trigger', 'source'] as const;
/** Every key of a `budgets` entry. */
const BUDGET_KEYS = ['credits', 'period', 'action', ...BUDGET_TARGETS, 'per'] as const;

/** One `budgets` entry, or one `agents.<name>.budget` / `triggers[].budget` entry. */
export interface BudgetEntryV3 {
  /** The limit in credits, above 0. */
  credits: number;
  /** Default `month`. UTC calendar periods; `total` never resets. */
  period?: BudgetPeriod;
  /** Default `block`: the gateway refuses requests (402 `budget_exceeded`). `warn` only alerts. */
  action?: BudgetAction;
  /** The served model. `kortix/<id>` and `<id>` are the same model. */
  model?: string;
  /** Not in an `agents.<name>.budget`: the block sets it. */
  agent?: string;
  /** Not in a `triggers[].budget`: the trigger sets it. */
  trigger?: string;
  source?: BudgetSource;
  per?: BudgetPer;
}

/** `models`: which models the gateway serves to this workspace. */
export interface ModelsBlockV3 {
  /** Absent: every model. */
  allowed?: string[];
}

/** One budget kortix.yaml declares, as the API sync stores it. */
export interface DeclaredGatewayBudget {
  /** Stable identity: targets + per + period + action, never credits (`agent=newsletter;period=day;action=block`). */
  key: string;
  credits: number;
  period: BudgetPeriod;
  action: BudgetAction;
  model: string | null;
  agent: string | null;
  trigger: string | null;
  source: string | null;
  per: BudgetPer | null;
}

/** Where a budget entry sits: a top-level entry, or an agent's / trigger's shorthand that fixes one target. */
interface BudgetSite {
  path: string;
  fixed?: { dimension: 'agent' | 'trigger'; value: string };
}

type Parsed = { budget: DeclaredGatewayBudget } | { problems: Array<{ path: string; message: string }> };

/** `kortix/<id>` and `<id>` name the same model. */
const sameModelId = (model: string): string => (model.startsWith('kortix/') ? model.slice('kortix/'.length) : model);
const keyPart = (value: string): string => value.replace(/[%;=]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);

function budgetKey(budget: Omit<DeclaredGatewayBudget, 'key'>): string {
  const parts: string[] = [];
  if (budget.model !== null) parts.push(`model=${keyPart(sameModelId(budget.model))}`);
  if (budget.agent !== null) parts.push(`agent=${keyPart(budget.agent)}`);
  if (budget.trigger !== null) parts.push(`trigger=${keyPart(budget.trigger)}`);
  if (budget.source !== null) parts.push(`source=${budget.source}`);
  if (budget.per !== null) parts.push(`per=${budget.per}`);
  parts.push(`period=${budget.period}`, `action=${budget.action}`);
  return parts.join(';');
}

const oneOf = (values: readonly string[]) => values.join(', ');

/** Read one budget entry. Every problem is named; a valid entry returns the budget. */
function parseBudgetEntry(entry: unknown, site: BudgetSite): Parsed {
  const problems: Array<{ path: string; message: string }> = [];
  const at = (key: string) => `${site.path}.${key}`;
  if (!isTable(entry)) {
    return { problems: [{ path: site.path, message: `a budget must be a map: \`credits\` and optional ${oneOf(allowedKeys(site))}.` }] };
  }
  const allowed = allowedKeys(site);
  for (const key of Object.keys(entry)) {
    if (key === 'credits' || allowed.includes(key)) continue;
    if (site.fixed && key === site.fixed.dimension) {
      problems.push({
        path: at(key),
        message: `\`${key}\` is set by the ${site.fixed.dimension}: this budget counts ${site.fixed.dimension} "${site.fixed.value}". Remove the key.`,
      });
    } else {
      problems.push({ path: at(key), message: `unknown budget key "${key}".${didYouMean(key, ['credits', ...allowed])} Allowed: credits, ${oneOf(allowed)}.` });
    }
  }
  const credits = entry.credits;
  if (credits === undefined || credits === null) {
    problems.push({ path: at('credits'), message: '`credits` is required: the limit in credits, a number above 0.' });
  } else if (typeof credits !== 'number' || !Number.isFinite(credits) || credits <= 0) {
    problems.push({ path: at('credits'), message: '`credits` must be a number above 0.' });
  }
  const pick = <T extends string>(key: string, values: readonly T[], fallback: T | null): T | null => {
    const value = entry[key];
    if (value === undefined || value === null) return fallback;
    if (typeof value === 'string' && (values as readonly string[]).includes(value)) return value as T;
    problems.push({ path: at(key), message: `\`${key}\` must be one of: ${oneOf(values)}.` });
    return fallback;
  };
  const period = pick('period', BUDGET_PERIODS, 'month')!;
  const action = pick('action', BUDGET_ACTIONS, 'block')!;
  const source = pick('source', BUDGET_SOURCES, null);
  const per = pick('per', BUDGET_PER, null);
  const name = (key: 'agent' | 'trigger'): string | null => {
    if (site.fixed?.dimension === key) return site.fixed.value;
    const value = entry[key];
    if (value === undefined || value === null) return null;
    if (typeof value === 'string' && SLUG_RE.test(value.trim())) return value.trim();
    problems.push({ path: at(key), message: `\`${key}\` must be ${key === 'agent' ? 'an agent name' : 'a trigger slug'} (lowercase letters, digits, "-" and "_").` });
    return null;
  };
  const agent = name('agent');
  const trigger = name('trigger');
  let model: string | null = null;
  if (entry.model !== undefined && entry.model !== null) {
    if (typeof entry.model === 'string' && entry.model.trim()) model = entry.model.trim();
    else problems.push({ path: at('model'), message: '`model` must be a model id, such as `kimi-k3.1-pro`.' });
  }
  if (per !== null && (per === 'agent' || per === 'trigger' || per === 'model')) {
    const fixed = { agent, trigger, model }[per];
    if (fixed !== null) {
      problems.push({
        path: at('per'),
        message:
          site.fixed?.dimension === per
            ? `\`per: ${per}\` is not allowed here: this budget already counts ${per} "${fixed}" only.`
            : `\`per: ${per}\` cannot be combined with \`${per}: ${fixed}\`: an each-${per} budget has no fixed ${per}. Remove one of them.`,
      });
    }
  }
  if (problems.length > 0) return { problems };
  const budget = { credits: credits as number, period, action, model, agent, trigger, source, per };
  return { budget: { key: budgetKey(budget), ...budget } };
}

function allowedKeys(site: BudgetSite): string[] {
  return BUDGET_KEYS.filter((key) => key !== 'credits' && key !== site.fixed?.dimension);
}

/** An agent's or a trigger's `budget`: one map, or a list of maps. */
function shorthandEntries(value: unknown, path: string): Array<{ entry: unknown; path: string }> {
  return Array.isArray(value) ? value.map((entry, index) => ({ entry, path: `${path}[${index}]` })) : [{ entry: value, path }];
}

interface BudgetCandidate {
  entry: unknown;
  site: BudgetSite;
}

/**
 * Every budget entry of the manifest, in precedence order: agent shorthands,
 * trigger shorthands, then `budgets`. A duplicate is reported on the later
 * entry, so a duplicate of a shorthand drops the top-level entry and never
 * turns the agent or trigger off.
 */
function budgetCandidates(manifest: Record<string, unknown>, issues?: ManifestIssue[]): BudgetCandidate[] {
  const out: BudgetCandidate[] = [];
  if (isTable(manifest.agents)) {
    for (const [name, block] of Object.entries(manifest.agents)) {
      if (!isTable(block) || block.budget === undefined || block.budget === null || !SLUG_RE.test(name)) continue;
      const path = `agents.${name}.budget`;
      if (Array.isArray(block.budget) && block.budget.length === 0) {
        issues?.push({ path, message: '`budget` must be a budget map or a non-empty list of them.', severity: 'error' });
        continue;
      }
      for (const item of shorthandEntries(block.budget, path)) out.push({ entry: item.entry, site: { path: item.path, fixed: { dimension: 'agent', value: name } } });
    }
  }
  const triggers = normalizeTriggerList(manifest.triggers);
  if (Array.isArray(triggers)) {
    triggers.forEach((trigger, index) => {
      if (!isTable(trigger) || trigger.budget === undefined || trigger.budget === null) return;
      const path = `triggers[${index}].budget`;
      // A trigger without a valid slug already has its own error and is off.
      const slug = typeof trigger.slug === 'string' ? trigger.slug.trim() : '';
      if (!SLUG_RE.test(slug)) return;
      if (Array.isArray(trigger.budget) && trigger.budget.length === 0) {
        issues?.push({ path, message: '`budget` must be a budget map or a non-empty list of them.', severity: 'error' });
        return;
      }
      for (const item of shorthandEntries(trigger.budget, path)) out.push({ entry: item.entry, site: { path: item.path, fixed: { dimension: 'trigger', value: slug } } });
    });
  }
  if (manifest.budgets !== undefined && manifest.budgets !== null) {
    if (!Array.isArray(manifest.budgets)) {
      issues?.push({ path: 'budgets', message: '`budgets` must be a list of budgets, each with `credits`.', severity: 'error' });
    } else {
      manifest.budgets.forEach((entry, index) => out.push({ entry, site: { path: `budgets[${index}]` } }));
    }
  }
  return out;
}

/** The agent names a budget's `agent:` may name without a warning: declared agents and the built-in ones. */
function knownAgents(manifest: Record<string, unknown>): Set<string> {
  const names = new Set<string>([...RUNTIME_BUILTIN_AGENTS, LEGACY_MY_KORTIX_AGENT_NAME, ...Object.values(BUILTIN_AGENTS).map((agent) => agent.agent)]);
  if (isTable(manifest.agents)) for (const name of Object.keys(manifest.agents)) names.add(name);
  return names;
}

/**
 * `budgets`, `models`, `agents.<name>.budget` and `triggers[].budget`. An
 * invalid `budgets` entry is dropped, an agent or a trigger with an invalid
 * `budget` is off, and an invalid `models` resets to every model
 * (`usableManifest`).
 */
export function validateSpendControls(manifest: Record<string, unknown>, issues: ManifestIssue[]): void {
  validateModels(manifest.models, 'models', issues);
  const seen = new Map<string, string>();
  const agents = knownAgents(manifest);
  for (const { entry, site } of budgetCandidates(manifest, issues)) {
    const parsed = parseBudgetEntry(entry, site);
    if ('problems' in parsed) {
      for (const problem of parsed.problems) issues.push({ ...problem, severity: 'error' });
      continue;
    }
    const first = seen.get(parsed.budget.key);
    if (first !== undefined) {
      issues.push({
        path: site.path,
        message: `duplicate budget: \`${first}\` has the same targets, per, period and action. Keep one of them.`,
        severity: 'error',
      });
      continue;
    }
    seen.set(parsed.budget.key, site.path);
    if (seen.size === MAX_BUDGETS_PER_WORKSPACE + 1) {
      issues.push({
        path: site.path,
        message: `this file declares more than ${MAX_BUDGETS_PER_WORKSPACE} budgets. A workspace holds at most ${MAX_BUDGETS_PER_WORKSPACE}: Kortix applies the first ${MAX_BUDGETS_PER_WORKSPACE}.`,
        severity: 'warning',
      });
    }
    if (!site.fixed && parsed.budget.agent !== null && !agents.has(parsed.budget.agent)) {
      issues.push({
        path: `${site.path}.agent`,
        message: `agent "${parsed.budget.agent}" is not declared in this file. The budget counts only sessions of an agent with that name.`,
        severity: 'warning',
      });
    }
  }
}

function validateModels(node: unknown, path: string, issues: ManifestIssue[]): void {
  if (node === undefined || node === null) return;
  if (!isTable(node)) {
    issues.push({ path, message: '`models` must be a map: `allowed`, a list of model ids.', severity: 'error' });
    return;
  }
  for (const key of Object.keys(node)) {
    if (key === 'allowed') continue;
    issues.push({ path: `${path}.${key}`, message: `unknown key "${key}".${didYouMean(key, ['allowed'])} Allowed: allowed.`, severity: 'error', unknownKey: true });
  }
  const allowed = node.allowed;
  if (allowed === undefined) return;
  if (!Array.isArray(allowed) || allowed.length === 0) {
    issues.push({
      path: `${path}.allowed`,
      message: '`models.allowed` must be a non-empty list of model ids. Remove the key to allow every model.',
      severity: 'error',
    });
    return;
  }
  if (allowed.length > MAX_ALLOWED_MODELS) {
    issues.push({ path: `${path}.allowed`, message: `\`models.allowed\` holds at most ${MAX_ALLOWED_MODELS} models.`, severity: 'error' });
  }
  allowed.forEach((model, index) => {
    if (typeof model !== 'string' || !model.trim()) {
      issues.push({ path: `${path}.allowed[${index}]`, message: 'must be a model id, such as `kimi-k3.1-pro`.', severity: 'error' });
    }
  });
}

/**
 * The budgets kortix.yaml declares: `budgets`, every `agents.<name>.budget`
 * (target agent = that agent) and every `triggers[].budget` (target trigger =
 * that trigger's slug, as the trigger sync reads it). Pass the parsed
 * manifest, or what `usableManifest` returns for it. An invalid entry is
 * skipped; of two entries with the same `key`, the first one counts; at most
 * the first `MAX_BUDGETS_PER_WORKSPACE` (100) are returned. Pure.
 */
export function declaredGatewayBudgets(manifest: unknown): DeclaredGatewayBudget[] {
  if (!isTable(manifest)) return [];
  const out: DeclaredGatewayBudget[] = [];
  const seen = new Set<string>();
  for (const { entry, site } of budgetCandidates(manifest)) {
    const parsed = parseBudgetEntry(entry, site);
    if ('problems' in parsed || seen.has(parsed.budget.key)) continue;
    seen.add(parsed.budget.key);
    out.push(parsed.budget);
    if (out.length === MAX_BUDGETS_PER_WORKSPACE) break;
  }
  return out;
}

/**
 * `models.allowed`: the only models the gateway serves to the workspace,
 * trimmed and without repeats. null: the key is absent or invalid, so every
 * model is allowed. Pure.
 */
export function declaredAllowedModels(manifest: unknown): string[] | null {
  if (!isTable(manifest) || !isTable(manifest.models)) return null;
  const allowed = manifest.models.allowed;
  if (!Array.isArray(allowed) || allowed.length === 0 || allowed.length > MAX_ALLOWED_MODELS) return null;
  if (!allowed.every((model) => typeof model === 'string' && model.trim())) return null;
  return [...new Set((allowed as string[]).map((model) => model.trim()))];
}
