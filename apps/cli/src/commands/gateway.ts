import { creditsToDollars } from '@kortix/shared';
import type {
  CreateGatewayBudgetInput,
  GatewayBudgetRow,
  GatewayBudgetTargets,
  GatewayBudgetsResponse,
  GatewayBudgetWriteResult,
  GatewayRoutingPolicyDocument,
  UpdateGatewayBudgetInput,
} from '@kortix/sdk';
import { ApiError } from '../api/client.ts';
import type { Auth } from '../api/auth.ts';
import { sdkBackendUrl } from '../api/sdk.ts';
import { fromWorkspaceAlias, splitHelp } from '../command-argv.ts';
import {
  emitJson,
  fail,
  resolveProjectContext,
  surfaceApiError,
  takeFlagBool,
  takeFlagValue,
} from '../command-helpers.ts';
import { C, creditAmount, credits, help, pad, status } from '../style.ts';
import { gatewayUsageQuery } from './gateway-usage.ts';

// The LLM-gateway control-plane for the linked project: how it ROUTES
// (default model / fallback / vision), METERS (spend budgets), EXPOSES itself
// (external gateway API keys), and is OBSERVED (usage / request logs) — plus a
// playground to test a model end to end. Deliberately its own command, not a
// `providers` subcommand: `providers` connects CREDENTIALS (a one-time input),
// while this configures ongoing gateway behavior. The split mirrors the API's
// own taxonomy — `/oauth` + `/secrets` (credentials) vs `/gateway/*` (this).
// Every handler wraps one `/projects/:id/gateway/*` route 1:1, so the CLI
// stays a thin, faithful client (see apps/api/src/projects/routes/gateway.ts).

const HELP = help`Usage: kortix gateway <subcommand> [options]

Configure and inspect the LLM gateway for the linked Kortix workspace — the
layer that routes every model request, meters spend, and exposes an
OpenAI-compatible endpoint. (Connect provider credentials with
\`kortix providers\`; pick per-agent models with \`kortix agents\`.)

Routing:
  routing [get]                     Show the effective default model, fallback
                                    chain, and vision fallback (+ where each
                                    resolves from). --json.
  routing set [flags]               Update the workspace routing policy:
    --default-model <id>              Default model ("" to clear).
    --vision-model <id>               Vision fallback for image requests that
                                      use a text-only default model.
    --fallback <id,id,…>              Fallback chain ("" to clear).
    --fallback-on transient|any-error
    --allowed-models <id,id,…>|all    The only models the gateway serves; \`all\`
                                      serves every model. The default, vision
                                      and fallback models must be in the list.
                                      A list in kortix.yaml is read-only here.
    --file <path|->                   Full policy JSON (stdin with -).
  routing reset                     Drop the workspace policy (fall back to
                                    account/platform defaults).
  routing preview <model> [--image] Resolve what a request would route to.

Spend:
  budget [ls]                       Budgets with their spend this period, their
                                    targets, reset time and, for an "each"
                                    budget, the values that spend most. --json.
  budget set --credits <n> [flags]  Create or change a budget. A request counts
                                    when it matches ALL the targets given.
    --period hour|day|week|month|total  Default month (UTC). total never resets.
    --action block|warn               Default block.
    --scope workspace|member  --user <id>   A member's own requests.
    --model <id>  --agent <name>  --trigger <slug>  --session <id>  --key <id>
    --source member|trigger|channel|api|system|unattributed
    --per member|session|agent|trigger|model
                                      The limit applies to each value separately.
    --id <budgetId>                   Change only the flags given on that budget.
                                    Without --id, a workspace budget with the
                                    same scope, targets, --per and --period is
                                    changed; else a new budget is created.
                                    --limit <n> is the older form: n x 100 credits.
                                    Budgets declared in kortix.yaml are read-only.
  budget rm <budgetId>              Remove a budget.

Access:
  keys [ls]                         External gateway API keys. --json.
  keys new <name>                   Mint a key (shown once).
  keys rm <keyId>                   Revoke a key.

Observability:
  usage [--days N]                  Request/error/cost totals + by-model. --json.
  usage --group-by <dims> [flags]   Cross-session spend/tokens over ALL matching
                                    ledger rows, no cap. dims: a comma list of
                                    model,agent,source,session,day (combinable).
      --since <ts> --until <ts>       Absolute window (ISO 8601); else --days N.
      --limit <N>  --cursor <c>       Page the GROUPS (default 500, max 1000).
      --all                           Drain every page of the fixed window.
                                    Paid wallet spend, BYOK provider spend,
                                    total and tokens are separate fields. --json.
  sources [--hours N]               Spend by source: trigger, member, channel, API (default 24h). --json.
  logs [--limit N] [--failed]       Recent gateway requests, N from 1 to 100 (default 50). --json.
  logs <logId|requestId>            One request's full detail (JSON).
  test <model…> [--prompt <text>]   Run a prompt through one or more models.

Global options:
  --workspace <id>   Operate on this workspace id (default: linked or \$KORTIX_PROJECT_ID).
  --host <name>      Operate against a non-default Kortix host.
  --json             Machine-readable output (read subcommands).
  -h, --help         Show this help.
`;

type CtxOpts = { projectArg?: string; hostArg?: string };

export async function runGateway(argv: string[]): Promise<number> {
  const helpCode = splitHelp(argv, HELP);
  if (helpCode !== null) return helpCode;

  const sub = argv[0];
  const rest = argv.slice(1);
  let json = false;
  let projectFlag: string | undefined;
  let hostFlag: string | undefined;
  try {
    json = takeFlagBool(rest, ['--json']);
    projectFlag = takeFlagValue(rest, ['--project', '--workspace']);
    hostFlag = takeFlagValue(rest, ['--host']);
  } catch (err) {
    return fail((err as Error).message);
  }
  const ctxOpts: CtxOpts = { projectArg: projectFlag, hostArg: hostFlag };

  switch (sub) {
    case 'routing':
      return gatewayRouting(rest, ctxOpts, json);
    case 'budget':
    case 'budgets':
      return gatewayBudget(rest, ctxOpts, json);
    case 'keys':
    case 'key':
      return gatewayKeys(rest, ctxOpts, json);
    case 'usage':
    case 'overview':
      return gatewayUsage(rest, ctxOpts, json);
    case 'sources':
    case 'source':
      return gatewaySources(rest, ctxOpts, json);
    case 'logs':
    case 'log':
      return gatewayLogs(rest, ctxOpts, json);
    case 'test':
    case 'playground':
      return gatewayTest(rest, ctxOpts, json);
    default:
      process.stderr.write(`${status.err(`unknown subcommand "${sub}"`)}\n\n${HELP}`);
      return 2;
  }
}

/** Spend, budget limits and costs: what the project spends, in credits. */
function spend(n: unknown): string {
  return credits(Number(n ?? 0));
}

// Emit JSON and return a success code — keeps the `if (json) return outJson(x)`
// call sites one line without the (biome-forbidden) comma operator.
function outJson(data: unknown): number {
  emitJson(data);
  return 0;
}

// Pull an optional leading positional action (e.g. `routing set`) off argv,
// defaulting when the next token is a flag or absent. Avoids a non-null
// assertion on `rest.shift()`.
function takeAction(rest: string[], fallback: string): string {
  if (rest[0] && !rest[0].startsWith('-')) return rest.shift() as string;
  return fallback;
}

// ── Routing policy ──────────────────────────────────────────────────────────
// The default model / fallback chain / vision model the gateway applies for
// this project (GET/PUT/DELETE /gateway/routing-policy). Read shows the
// EFFECTIVE resolution (project → account → platform) so it's clear where each
// value comes from.

type RoutingPolicyDoc = GatewayRoutingPolicyDocument;

async function gatewayRouting(rest: string[], opts: CtxOpts, json: boolean): Promise<number> {
  const action = takeAction(rest, 'get');
  const ctx = await resolveProjectContext(opts);
  if (!ctx) return 1;
  const base = `/workspaces/${ctx.projectId}/gateway/routing-policy`;

  try {
    if (action === 'get' || action === 'show') {
      const doc = await ctx.client.get<RoutingPolicyDoc>(base);
      if (json) return outJson(doc);
      return renderRouting(doc);
    }
    if (action === 'reset') {
      const doc = await ctx.client.delete<RoutingPolicyDoc>(base);
      if (json) return outJson(doc);
      process.stdout.write(
        `\n  ${status.ok('routing policy reset to account/platform defaults')}\n\n`,
      );
      return renderRouting(doc);
    }
    if (action === 'preview') {
      const model = rest.find((a) => !a.startsWith('-'));
      if (!model) return fail('preview needs a model id');
      const image = rest.includes('--image');
      const res = await ctx.client.post<unknown>(`${base}/preview`, {
        requestedModel: model,
        imageInput: image,
      });
      if (json) return outJson(res);
      return outJson(res); // preview is inherently machine-shaped
    }
    if (action === 'set') {
      // Convenience flags for the common fields; --file/- for a full JSON body.
      let defaultModel: string | undefined;
      let visionModel: string | undefined;
      let fallback: string | undefined;
      let fallbackOn: string | undefined;
      let allowedModels: string | undefined;
      let file: string | undefined;
      try {
        defaultModel = takeFlagValue(rest, ['--default-model', '--default']);
        visionModel = takeFlagValue(rest, ['--vision-model', '--vision']);
        fallback = takeFlagValue(rest, ['--fallback']);
        fallbackOn = takeFlagValue(rest, ['--fallback-on']);
        allowedModels = takeFlagValue(rest, ['--allowed-models']);
        file = takeFlagValue(rest, ['--file']);
      } catch (err) {
        return fail((err as Error).message);
      }

      let body: Record<string, unknown>;
      if (file !== undefined) {
        const raw = file === '-' ? await readStdin() : await Bun.file(file).text();
        body = JSON.parse(raw) as Record<string, unknown>;
      } else {
        // Merge onto the current stored policy so a single field can be changed
        // without clobbering the rest.
        const current = await ctx.client.get<RoutingPolicyDoc>(base);
        body = {
          defaultModel: current.project.defaultModel,
          visionModel: current.project.visionModel,
          defaultFallback: current.project.defaultFallback,
          rules: current.project.rules,
          modelGenerationConfig: current.project.modelGenerationConfig ?? {},
        };
        if (defaultModel !== undefined) body.defaultModel = defaultModel || null;
        if (visionModel !== undefined) body.visionModel = visionModel || null;
        if (fallback !== undefined) {
          const models = fallback
            .split(',')
            .map((m) => m.trim())
            .filter(Boolean);
          body.defaultFallback = models.length
            ? {
                models,
                fallbackOn:
                  fallbackOn ?? current.project.defaultFallback?.fallbackOn ?? 'transient',
              }
            : null;
        } else if (fallbackOn !== undefined && body.defaultFallback) {
          (body.defaultFallback as { fallbackOn: string }).fallbackOn = fallbackOn;
        }
        // Absent = the API keeps the stored list (also a kortix.yaml one).
        if (allowedModels !== undefined) {
          const models = allowedModels.split(',').map((m) => m.trim()).filter(Boolean);
          if (allowedModels.trim() !== 'all' && !models.length) {
            return fail('--allowed-models needs model ids (a,b) or all');
          }
          body.allowedModels = allowedModels.trim() === 'all' ? null : models;
        }
      }

      const doc = await ctx.client.put<RoutingPolicyDoc>(base, body);
      if (json) return outJson(doc);
      process.stdout.write(`\n  ${status.ok('routing policy updated')}\n\n`);
      return renderRouting(doc);
    }
    process.stderr.write(
      `${status.err(`unknown routing action "${action}"`)} — get | set | reset | preview\n`,
    );
    return 2;
  } catch (err) {
    return declaredRefusal(err) ?? surfaceApiError(err);
  }
}

/** The models the gateway serves: the list, or every model; a kortix.yaml list is marked read-only. */
function allowedModelsText(project: RoutingPolicyDoc['project']): string {
  const models = project.allowedModels;
  if (!models) return 'every model';
  const declared = project.allowedModelsDeclared ? `  ${C.dim}(kortix.yaml, read-only)${C.reset}` : '';
  return `${models.join(', ')}${declared}`;
}

function renderRouting(doc: RoutingPolicyDoc): number {
  const e = doc.effective;
  const fb = e.defaultFallback.models.length
    ? `${e.defaultFallback.models.join(' → ')} (${e.defaultFallback.fallbackOn})`
    : '—';
  process.stdout.write(
    `\n  ${C.dim}EFFECTIVE ROUTING${C.reset}\n` +
      `  default model   ${C.bold}${e.defaultModel}${C.reset} ${C.dim}(${e.defaultModelSource})${C.reset}\n` +
      `  vision fallback ${e.visionModel} ${C.dim}(used when the default model cannot see images)${C.reset}\n` +
      `  fallback        ${fb}\n` +
      `  allowed models  ${allowedModelsText(doc.project)}\n`,
  );
  if (doc.project.rules.length) {
    process.stdout.write(`\n  ${C.dim}PER-MODEL RULES${C.reset}\n`);
    for (const r of doc.project.rules) {
      process.stdout.write(`  ${r.model} → ${r.fallbackModels.join(' → ')} (${r.fallbackOn})\n`);
    }
  }
  if (doc.capabilities?.write === false) {
    process.stdout.write(
      `\n  ${C.dim}(read-only — you lack customize-write on this workspace)${C.reset}\n`,
    );
  }
  process.stdout.write('\n');
  return 0;
}

// ── Budgets ─────────────────────────────────────────────────────────────────
// GET/POST/PUT /gateway/budgets, DELETE /gateway/budgets/:id. Amounts travel
// as `limit_usd`/`spent_usd` and print as credits only.

const BUDGET_PERIODS = ['hour', 'day', 'week', 'month', 'total'] as const;
const BUDGET_PER = ['member', 'session', 'agent', 'trigger', 'model'] as const;
const BUDGET_SOURCES = ['member', 'trigger', 'channel', 'api', 'system', 'unattributed'] as const;
const BUDGET_ACTIONS = ['block', 'warn'] as const;

/** The target fields, in the order the CLI names them. */
const TARGET_FIELDS = ['model', 'agent', 'trigger', 'source', 'session_id', 'key_id'] as const;
type TargetField = (typeof TARGET_FIELDS)[number];
const TARGET_WORDS: Record<TargetField, string> = {
  model: 'model',
  agent: 'agent',
  trigger: 'trigger',
  source: 'source',
  session_id: 'session',
  key_id: 'key',
};

/** `kortix/<id>` and `<id>` name the same model (the API's rule). */
function sameModel(model: string | null | undefined): string | null {
  if (!model) return null;
  return model.startsWith('kortix/') ? model.slice('kortix/'.length) : model;
}

function oneOf<T extends string>(flag: string, value: string | undefined, allowed: readonly T[]): T | undefined {
  if (value === undefined) return undefined;
  if (!(allowed as readonly string[]).includes(value)) {
    throw new Error(`${flag} must be one of ${allowed.join(', ')}`);
  }
  return value as T;
}

/** The budget's name: the API's label, else the scope and targets in words. */
function budgetName(b: GatewayBudgetRow): string {
  if (b.label) return b.label;
  const member = b.subject_email ?? b.subject_user_id;
  const who = b.scope !== 'member' ? 'Workspace budget' : member ? `Member ${member} budget` : 'Member budget';
  const targets = TARGET_FIELDS.filter((f) => b[f]).map((f) => `${TARGET_WORDS[f]} ${b[f]}`);
  return targets.length ? `${who}: ${targets.join(', ')}` : who;
}

function renderBudget(b: GatewayBudgetRow): string {
  const declared = b.origin === 'declared' ? `  ${C.dim}(kortix.yaml, read-only)${C.reset}` : '';
  const head = `  ${C.bold}${budgetName(b)}${C.reset}  ${C.faded}${b.budget_id}${C.reset}${declared}\n`;
  const per = b.per ? ` for each ${b.per}` : '';
  // The spend in the budget's own period: what the gateway checks (KRTX-1725).
  // An "each" budget reports its highest value.
  const spent = typeof b.spent_usd === 'number' ? `${creditAmount(b.spent_usd)} of ` : '';
  const highest = b.per && typeof b.spent_usd === 'number' ? ' (highest)' : '';
  const window = b.period === 'total' ? 'in total' : `per ${b.period}`;
  const reset = b.period === 'total' ? 'never resets' : b.resets_at ? `resets ${b.resets_at}` : '';
  const facts = [`${spent}${spend(b.limit_usd)} ${window}${per}${highest}`, b.action, reset].filter(Boolean);
  let out = `${head}    ${facts.join(' · ')}\n`;
  for (const top of b.top ?? []) {
    out += `      ${top.value}  ${C.dim}${spend(top.spent_usd)}${C.reset}\n`;
  }
  return out;
}

/** The budget write the flags describe, or a usage error. */
interface BudgetFlags {
  id?: string;
  scope?: 'project' | 'member';
  user?: string;
  limitUsd?: number;
  period?: (typeof BUDGET_PERIODS)[number];
  action?: (typeof BUDGET_ACTIONS)[number];
  per?: (typeof BUDGET_PER)[number];
  targets: Omit<GatewayBudgetTargets, 'per'>;
}

function takeBudgetFlags(rest: string[]): BudgetFlags {
  const scope = fromWorkspaceAlias(takeFlagValue(rest, ['--scope']));
  if (scope !== undefined && scope !== 'project' && scope !== 'member') {
    throw new Error('--scope must be one of workspace, member');
  }
  const creditsFlag = takeFlagValue(rest, ['--credits']);
  const limit = takeFlagValue(rest, ['--limit']);
  if (creditsFlag !== undefined && limit !== undefined) throw new Error('Pass --credits or --limit, not both');
  const amount = creditsFlag ?? limit;
  let limitUsd: number | undefined;
  if (amount !== undefined) {
    const n = Number(amount);
    if (!Number.isFinite(n) || n <= 0) throw new Error(`${creditsFlag !== undefined ? '--credits' : '--limit'} must be a positive number`);
    // --credits counts credits; --limit is the API amount (100 credits each).
    limitUsd = creditsFlag !== undefined ? creditsToDollars(n) : n;
  }
  const targets: BudgetFlags['targets'] = {};
  const model = takeFlagValue(rest, ['--model']);
  const agent = takeFlagValue(rest, ['--agent']);
  const trigger = takeFlagValue(rest, ['--trigger']);
  const source = oneOf('--source', takeFlagValue(rest, ['--source']), BUDGET_SOURCES);
  const session = takeFlagValue(rest, ['--session']);
  const key = takeFlagValue(rest, ['--key']);
  if (model !== undefined) targets.model = model;
  if (agent !== undefined) targets.agent = agent;
  if (trigger !== undefined) targets.trigger = trigger;
  if (source !== undefined) targets.source = source;
  if (session !== undefined) targets.session_id = session;
  if (key !== undefined) targets.key_id = key;
  return {
    id: takeFlagValue(rest, ['--id']),
    scope,
    user: takeFlagValue(rest, ['--user']),
    limitUsd,
    period: oneOf('--period', takeFlagValue(rest, ['--period']), BUDGET_PERIODS),
    action: oneOf('--action', takeFlagValue(rest, ['--action']), BUDGET_ACTIONS),
    per: oneOf('--per', takeFlagValue(rest, ['--per']), BUDGET_PER),
    targets,
  };
}

/** Only the fields the flags name: the PUT body of `--id`. */
function budgetPatch(id: string, f: BudgetFlags): UpdateGatewayBudgetInput {
  return {
    budget_id: id,
    ...(f.scope ? { scope: f.scope } : f.user ? { scope: 'member' as const } : {}),
    ...(f.user ? { subject_user_id: f.user } : {}),
    ...(f.limitUsd !== undefined ? { limit_usd: f.limitUsd } : {}),
    ...(f.period ? { period: f.period } : {}),
    ...(f.action ? { action: f.action } : {}),
    ...f.targets,
    ...(f.per ? { per: f.per } : {}),
  };
}

/** A whole budget definition: the POST body. */
function budgetDefinition(f: BudgetFlags & { limitUsd: number }): CreateGatewayBudgetInput & { scope: 'project' | 'member' } {
  const scope = f.scope ?? (f.user ? 'member' : 'project');
  return {
    scope,
    ...(scope === 'member' && f.user ? { subject_user_id: f.user } : {}),
    limit_usd: f.limitUsd,
    ...(f.period ? { period: f.period } : {}),
    ...(f.action ? { action: f.action } : {}),
    ...f.targets,
    ...(f.per ? { per: f.per } : {}),
  };
}

/**
 * The workspace (runtime) budget this definition changes: the same scope,
 * member, targets, `per` and period. A kortix.yaml budget never matches.
 */
function matchingBudget(rows: GatewayBudgetRow[], def: ReturnType<typeof budgetDefinition>): GatewayBudgetRow | undefined {
  const period = def.period ?? 'month';
  return rows.find(
    (b) =>
      b.origin !== 'declared' &&
      b.scope === def.scope &&
      (b.subject_user_id ?? null) === (def.subject_user_id ?? null) &&
      b.period === period &&
      (b.per ?? null) === (def.per ?? null) &&
      TARGET_FIELDS.every((f) =>
        f === 'model' ? sameModel(b.model) === sameModel(def.model) : (b[f] ?? null) === (def[f] ?? null),
      ),
  );
}

/** A 409 for a kortix.yaml-owned value: print the API's sentence as it is. */
function declaredRefusal(err: unknown): number | null {
  if (!(err instanceof ApiError) || err.status !== 409) return null;
  process.stderr.write(`${status.err(err.message)}\n`);
  return 1;
}

async function gatewayBudget(rest: string[], opts: CtxOpts, json: boolean): Promise<number> {
  const action = takeAction(rest, 'ls');
  const ctx = await resolveProjectContext(opts);
  if (!ctx) return 1;
  const base = `/workspaces/${ctx.projectId}/gateway/budgets`;

  try {
    if (action === 'ls' || action === 'list') {
      const data = await ctx.client.get<GatewayBudgetsResponse>(base);
      if (json) return outJson(data);
      process.stdout.write(
        `\n  ${C.dim}WORKSPACE SPEND (this month)${C.reset}  ${spend(data.project_spend?.cost)} · ${data.project_spend?.requests ?? 0} req\n`,
      );
      if (data.budgets?.length) {
        process.stdout.write(`\n  ${C.dim}BUDGETS${C.reset}\n`);
        for (const b of data.budgets) process.stdout.write(renderBudget(b));
      } else {
        process.stdout.write(`\n  ${C.dim}No budgets set.${C.reset}\n`);
      }
      process.stdout.write('\n');
      return 0;
    }
    if (action === 'set') {
      let flags: BudgetFlags;
      try {
        flags = takeBudgetFlags(rest);
      } catch (err) {
        return fail((err as Error).message);
      }
      let result: GatewayBudgetWriteResult;
      let verb: 'created' | 'updated';
      if (flags.id) {
        result = await ctx.client.put<GatewayBudgetWriteResult>(base, budgetPatch(flags.id, flags));
        verb = 'updated';
      } else {
        if (flags.limitUsd === undefined) return fail('Pass --credits <n> (or --id <budgetId> to change one budget).');
        const def = budgetDefinition({ ...flags, limitUsd: flags.limitUsd });
        // Without a target, `--per`, or an hour/total period this is the
        // original command: one budget per scope and member, and a new
        // `--period` changes that budget's period (the server's upsert).
        const plain = !flags.per && Object.keys(flags.targets).length === 0 && flags.period !== 'hour' && flags.period !== 'total';
        const current = plain ? null : await ctx.client.get<GatewayBudgetsResponse>(base);
        const match = current ? matchingBudget(current.budgets ?? [], def) : undefined;
        if (plain) {
          result = await ctx.client.put<GatewayBudgetWriteResult>(base, def);
          verb = 'updated';
        } else if (match) {
          result = await ctx.client.put<GatewayBudgetWriteResult>(base, { budget_id: match.budget_id, ...def });
          verb = 'updated';
        } else {
          result = await ctx.client.post<GatewayBudgetWriteResult>(base, def);
          verb = 'created';
        }
      }
      const id = result.budget_id ?? flags.id;
      // Re-read for the label the API gives the budget.
      const after = await ctx.client.get<GatewayBudgetsResponse>(base);
      const row = after.budgets?.find((b) => b.budget_id === id);
      if (json) return outJson({ ...result, budget: row ?? null });
      const name = row ? budgetName(row) : `${spend(flags.limitUsd)} ${flags.period === 'total' ? 'in total' : `per ${flags.period ?? 'month'}`}`;
      process.stdout.write(`\n  ${status.ok(`budget ${verb}: ${name}${id ? `  ${id}` : ''}`)}\n\n`);
      return 0;
    }
    if (action === 'rm' || action === 'delete') {
      const id = rest.find((a) => !a.startsWith('-'));
      if (!id) return fail('budget rm needs a budget id');
      await ctx.client.delete(`${base}/${encodeURIComponent(id)}`);
      process.stdout.write(`\n  ${status.ok(`budget ${id} removed`)}\n\n`);
      return 0;
    }
    process.stderr.write(`${status.err(`unknown budget action "${action}"`)} — ls | set | rm\n`);
    return 2;
  } catch (err) {
    return declaredRefusal(err) ?? surfaceApiError(err);
  }
}

// ── External gateway API keys ───────────────────────────────────────────────

// The gateway base a key is used against — {base}/v1/chat/completions is the
// OpenAI-compatible endpoint. The API reports the standalone gateway's public
// origin (LLM_GATEWAY_BASE_URL) and null when it has none; then the API's own
// public mount is the gateway, <api origin>/v1/llm (the self-host convention).
// sdkBackendUrl normalizes the configured base, so a host URL with or without
// a /v1 suffix resolves to the same origin.
function gatewayUrl(auth: Auth, fromApi: unknown): string {
  const url = typeof fromApi === 'string' ? fromApi.trim() : '';
  if (url) return url;
  return `${new URL(sdkBackendUrl(auth.api_base)).origin}/v1/llm`;
}

async function gatewayKeys(rest: string[], opts: CtxOpts, json: boolean): Promise<number> {
  const action = takeAction(rest, 'ls');
  const ctx = await resolveProjectContext(opts);
  if (!ctx) return 1;
  const base = `/workspaces/${ctx.projectId}/gateway/keys`;

  try {
    if (action === 'ls' || action === 'list') {
      const data = await ctx.client.get<any>(base);
      const gw = gatewayUrl(ctx.auth, data.gateway_url);
      if (json) return outJson({ ...data, gateway_url: gw });
      process.stdout.write(`\n  ${C.dim}Gateway URL: ${gw}${C.reset}\n\n`);
      if (!data.keys?.length) {
        process.stdout.write(
          `  ${C.dim}No gateway keys. Create one: kortix gateway keys new <name>${C.reset}\n\n`,
        );
        return 0;
      }
      const nameW = Math.max(...data.keys.map((k: any) => (k.name ?? '').length), 4);
      for (const k of data.keys) {
        const dot = k.status === 'active' ? `${C.green}●${C.reset}` : `${C.faded}○${C.reset}`;
        process.stdout.write(
          `  ${dot} ${pad(k.name ?? '', nameW)}  ${C.dim}${k.key_prefix}…  ${k.status}${C.reset}\n`,
        );
      }
      process.stdout.write('\n');
      return 0;
    }
    if (action === 'new' || action === 'create') {
      const name = rest.find((a) => !a.startsWith('-'));
      if (!name) return fail('keys new needs a name');
      const created = await ctx.client.post<any>(base, { name });
      const gw = gatewayUrl(ctx.auth, created.gateway_url);
      if (json) return outJson({ ...created, gateway_url: gw });
      process.stdout.write(
        `\n  ${status.ok(`created gateway key "${name}"`)}\n\n` +
          `  ${C.bold}${created.secret_key}${C.reset}\n\n` +
          `  ${C.dim}Shown once — store it now. Use as the Bearer token against the gateway URL:${C.reset}\n` +
          `  ${C.bold}${gw}/v1/chat/completions${C.reset}\n\n`,
      );
      return 0;
    }
    if (action === 'rm' || action === 'revoke' || action === 'delete') {
      const id = rest.find((a) => !a.startsWith('-'));
      if (!id) return fail('keys rm needs a key id');
      await ctx.client.delete(`${base}/${encodeURIComponent(id)}`);
      process.stdout.write(`\n  ${status.ok(`gateway key ${id} revoked`)}\n\n`);
      return 0;
    }
    process.stderr.write(`${status.err(`unknown keys action "${action}"`)} — ls | new | rm\n`);
    return 2;
  } catch (err) {
    return surfaceApiError(err);
  }
}

// ── Usage / analytics ───────────────────────────────────────────────────────

async function gatewayUsage(rest: string[], opts: CtxOpts, json: boolean): Promise<number> {
  // The new cross-session query layer is engaged only when a new flag is
  // present; a bare `usage` / `usage --days N` keeps the legacy overview output
  // byte-for-byte.
  if (
    rest.some(
      (a) =>
        a === '--group-by' ||
        a.startsWith('--group-by=') ||
        a === '--group' ||
        a.startsWith('--group=') ||
        a === '--since' ||
        a.startsWith('--since=') ||
        a === '--until' ||
        a.startsWith('--until=') ||
        a === '--all' ||
        a === '--cursor' ||
        a.startsWith('--cursor=') ||
        a === '--limit' ||
        a.startsWith('--limit='),
    )
  ) {
    return gatewayUsageQuery(rest, opts, json);
  }
  const ctx = await resolveProjectContext(opts);
  if (!ctx) return 1;
  let days: string | undefined;
  try {
    days = takeFlagValue(rest, ['--days']);
  } catch (err) {
    return fail((err as Error).message);
  }
  const q = days ? `?days=${encodeURIComponent(days)}` : '';
  try {
    const [overview, breakdown] = await Promise.all([
      ctx.client.get<any>(`/workspaces/${ctx.projectId}/gateway/overview${q}`),
      ctx.client.get<any>(`/workspaces/${ctx.projectId}/gateway/breakdown${q}`),
    ]);
    if (json) return outJson({ overview, breakdown });
    process.stdout.write(
      `\n  ${C.dim}LAST ${overview.window_days}d${C.reset}  ` +
        `${overview.requests} req · ${overview.errors} err · ${spend(overview.total_cost)} · ` +
        `${overview.input_tokens}/${overview.output_tokens} tok\n` +
        `  LLM estimated usage value (not a bill): ${overview.estimated_usage_value == null ? 'unknown' : spend(overview.estimated_usage_value)} · priced ${overview.priced_requests ?? 0}; unpriced ${overview.unpriced_requests ?? 0}\n` +
        `  ${overview.valuation?.coverage ?? 'Estimate coverage unavailable'}\n`,
    );
    if (breakdown.models?.length) {
      process.stdout.write(`\n  ${C.dim}BY MODEL${C.reset}\n`);
      for (const m of breakdown.models) {
        process.stdout.write(
          `  ${pad(m.model, 28)} ${String(m.requests).padStart(5)} req  ${spend(m.cost)}  ${C.dim}${m.provider}${C.reset}\n`,
        );
      }
    }
    process.stdout.write('\n');
    return 0;
  } catch (err) {
    return surfaceApiError(err);
  }
}

async function gatewaySources(rest: string[], opts: CtxOpts, json: boolean): Promise<number> {
  let hours: string | undefined;
  try {
    hours = takeFlagValue(rest, ['--hours']);
  } catch (err) {
    return fail((err as Error).message);
  }
  const ctx = await resolveProjectContext(opts);
  if (!ctx) return 1;
  const q = hours ? `?hours=${encodeURIComponent(hours)}` : '';
  try {
    const data = await ctx.client.get<any>(`/workspaces/${ctx.projectId}/gateway/sources${q}`);
    if (json) return outJson(data);
    const t = data.total ?? {};
    process.stdout.write(
      `\n  ${C.dim}LAST ${data.window_hours}h${C.reset}  ` +
        `${t.requests ?? 0} req · ${t.sessions ?? 0} sessions · ${spend(t.cost)} · ` +
        `avg ${Number(t.avg_input_tokens ?? 0).toLocaleString('en-US')} input tok/req\n` +
        `  LLM estimated usage value (not a bill): ${t.estimated_usage_value == null ? 'unknown' : spend(t.estimated_usage_value)} · priced ${t.priced_requests ?? 0}; unpriced ${t.unpriced_requests ?? 0}\n` +
        `  ${data.valuation?.coverage ?? 'Estimate coverage unavailable'}\n`,
    );
    if (data.sources?.length) {
      process.stdout.write(`\n  ${C.dim}BY SOURCE${C.reset}\n`);
      for (const s of data.sources) {
        process.stdout.write(
          `  ${pad(s.source, 40)} ${spend(s.cost).padStart(14)}  ${String(s.sessions).padStart(4)} sess  ` +
            `${String(s.requests).padStart(6)} req  estimate ${s.estimated_usage_value == null ? 'unknown' : spend(s.estimated_usage_value)}  ${C.dim}avg ${Number(s.avg_input_tokens).toLocaleString('en-US')} tok${C.reset}\n`,
        );
      }
    }
    process.stdout.write('\n');
    return 0;
  } catch (err) {
    return surfaceApiError(err);
  }
}

async function gatewayLogs(rest: string[], opts: CtxOpts, json: boolean): Promise<number> {
  // Pull flags off FIRST so a flag VALUE (e.g. the `3` in `--limit 3`) is never
  // mistaken for a positional logId.
  let limit: string | undefined;
  const failed = takeFlagBool(rest, ['--failed']);
  try {
    limit = takeFlagValue(rest, ['--limit']);
  } catch (err) {
    return fail((err as Error).message);
  }
  const ctx = await resolveProjectContext(opts);
  if (!ctx) return 1;
  // `gateway logs <logId|requestId>` fetches one row's full request/response detail.
  const id = rest.find((a) => !a.startsWith('-'));
  try {
    if (id) {
      const row = await ctx.client.get<any>(
        `/workspaces/${ctx.projectId}/gateway/logs/${encodeURIComponent(id)}`,
      );
      return outJson(row);
    }
    const params = new URLSearchParams();
    if (limit) params.set('limit', limit);
    if (failed) params.set('ok', 'false');
    const qs = params.toString();
    const data = await ctx.client.get<any>(
      `/workspaces/${ctx.projectId}/gateway/logs${qs ? `?${qs}` : ''}`,
    );
    if (json) return outJson(data);
    if (!data.logs?.length) {
      process.stdout.write(`\n  ${C.dim}No gateway requests logged.${C.reset}\n\n`);
      return 0;
    }
    process.stdout.write('\n');
    for (const l of data.logs) {
      const dot = l.ok ? `${C.green}●${C.reset}` : `${C.red}●${C.reset}`;
      const err = l.ok
        ? ''
        : ` ${C.red}${l.error_code ?? ''}${C.reset} ${C.dim}${(l.error_message ?? '').slice(0, 80)}${C.reset}`;
      process.stdout.write(
        `  ${dot} ${pad(l.requested_model ?? '', 24)} ${String(l.status).padStart(3)} ${String(l.latency_ms ?? 0).padStart(5)}ms  ${C.faded}${l.request_id}${C.reset}${err}\n`,
      );
    }
    process.stdout.write('\n');
    return 0;
  } catch (err) {
    return surfaceApiError(err);
  }
}

// ── Playground (test a model end-to-end through the gateway) ─────────────────

async function gatewayTest(rest: string[], opts: CtxOpts, json: boolean): Promise<number> {
  let prompt: string | undefined;
  try {
    prompt = takeFlagValue(rest, ['--prompt', '-p']);
  } catch (err) {
    return fail((err as Error).message);
  }
  const models = rest.filter((a) => !a.startsWith('-'));
  if (!models.length) return fail('pass at least one model id');
  const ctx = await resolveProjectContext(opts);
  if (!ctx) return 1;
  try {
    const data = await ctx.client.post<any>(`/workspaces/${ctx.projectId}/gateway/playground`, {
      prompt: prompt ?? 'Reply with exactly: pong',
      models,
    });
    const gw = gatewayUrl(ctx.auth, data.gateway_url);
    if (json) return outJson({ ...data, gateway_url: gw });
    process.stdout.write(`\n  ${C.dim}Gateway URL: ${gw}${C.reset}\n\n`);
    for (const r of data.results ?? []) {
      if (r.ok) {
        process.stdout.write(
          `  ${status.ok(r.model)} ${C.dim}${r.latency_ms}ms · ${r.input_tokens}/${r.output_tokens} tok${C.reset}\n` +
            `    ${String(r.output ?? '').slice(0, 200)}\n`,
        );
      } else {
        process.stdout.write(`  ${status.err(r.model)} ${C.dim}${r.error ?? 'failed'}${C.reset}\n`);
      }
    }
    process.stdout.write('\n');
    return (data.results ?? []).every((r: any) => r.ok) ? 0 : 1;
  } catch (err) {
    return surfaceApiError(err);
  }
}

async function readStdin(): Promise<string> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of Bun.stdin.stream()) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}
