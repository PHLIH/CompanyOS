/**
 * The agent rules on the Kortix API: one decision per operation, allow, ask
 * or block, for every request an agent session makes. The `kortix` connector
 * is a connector like every other, so its rules use the connector rule engine
 * (`connectors/policy.ts`) with the operation id as the action path.
 *
 * Order (first answer wins):
 *   1. exposure `human`: block. An operation for people only.
 *   1b. the session is untrusted (shared/session-trust.ts): the untrusted
 *      rules, which no workspace rule can loosen.
 *   1c. a HUMAN_ONLY action (minting a credential, paying, deleting the
 *      workspace): always ask a person. A workspace rule can block it, never
 *      allow it; the approved run passes authorize's HUMAN_ONLY wall.
 *   2. project `policies:` that name `kortix.` (`kortix.secrets.*`).
 *      A pattern that does not name `kortix` (`*`, `*.delete*`) is about the
 *      workspace's other connectors and does not apply here.
 *   3. the agent's policy set on `kortix`; else its `kortix_permissions`
 *      list read as rules: allow a listed action, block every other one.
 *   4. the `kortix` connector's base rules.
 *   5. allow: the IAM role (the ceiling) still decides in the handler.
 *
 * Design: `.agents/skills/learnings/work/kortix-surface/README.md`.
 */
import type { AgentGrant } from '@kortix/db';
import { type Policy, type PolicyAction, resolveEffectiveRule } from '../connectors/policy';
import type { Operation } from '../shared/operation-registry';
import { isHumanOnlyAction, toLegacyAction } from '@kortix/shared/workspace-actions';
import { agentListAllows } from './agent-scope';

export { agentListAllows };

export const KORTIX_CONNECTOR_SLUG = 'kortix';

/**
 * What an untrusted session may never do, by IAM action prefix: read or
 * change secrets, credentials, keys, members, IAM or billing. A hijacked
 * session must not reach what would let its author in.
 */
const UNTRUSTED_BLOCKED_PREFIXES = [
  'project.secret.',
  'project.credentials.',
  'project.gateway.keys.',
  'project.members.',
  'member.',
  'token.',
  'iam.',
  'billing.',
  'account.',
] as const;

/**
 * Operations that are the connector gateway itself: the gateway applies the
 * untrusted rules to the connector action inside (a read passes, a write asks),
 * so the call to the gateway has no untrusted answer of its own.
 */
const GATEWAY_OPERATIONS: ReadonlySet<string> = new Set(['connectors.call', 'connectors.session.call']);

/** The untrusted rules: block the sensitive actions, ask before any other write, allow reads. Null: no say. */
export function untrustedDecision(operation: Pick<Operation, 'id' | 'action' | 'method'>): KortixRuleDecision | null {
  if (GATEWAY_OPERATIONS.has(operation.id)) return null;
  if (UNTRUSTED_BLOCKED_PREFIXES.some((prefix) => operation.action.startsWith(prefix))) return { action: 'block', source: 'untrusted' };
  if (operation.method !== 'GET' && operation.method !== 'HEAD') return { action: 'require_approval', source: 'untrusted' };
  return null;
}

export type KortixRuleSource = 'exposure' | 'untrusted' | 'always_ask' | 'project' | 'policy_set' | 'agent_permissions' | 'connector' | 'default' | 'boundary';

export interface KortixRuleDecision {
  action: PolicyAction;
  source: KortixRuleSource;
  /** The rule that decided, when a rule did. */
  rule?: Policy;
}

export interface KortixRuleInput {
  operation: Operation;
  grant: AgentGrant | null;
  /** Every project rule; only those that name `kortix.` apply. */
  projectPolicies: Policy[];
  /** The agent's set on `kortix`: undefined = no set assigned, null = assigned but missing. */
  setPolicies?: Policy[] | null;
  connectorPolicies?: Policy[];
  /** The calling session's trust; absent = principal. */
  trust?: 'principal' | 'untrusted';
  /** The request's arguments (path parameters, query, JSON body), for rules with conditions. */
  args?: Record<string, unknown> | null;
  argsAvailable?: boolean;
  /**
   * The agents this write configures (its config, scope, secret grants,
   * triggers) and the calling agent. Its own: `kortix.@self` (default Allow).
   * Another's: `kortix.@agents.<name>`, then `kortix.@agents` (default Ask).
   * In the agent's rule set the same keys drop `kortix.` (`@self`, `@agents`).
   */
  boundary?: AgentBoundaryInput;
}

/** A project rule about the `kortix` connector: its pattern starts with `kortix.`. */
export function isKortixPolicy(policy: Policy): boolean {
  return policy.match.toLowerCase().startsWith(`${KORTIX_CONNECTOR_SLUG}.`);
}

/** The agents a write configures, and what the access model says about them (apps/api/src/access/agent-boundary.ts). */
export interface AgentBoundaryInput {
  caller: string;
  targets: string[];
  /** Targets the caller may edit by relation. */
  related?: ReadonlySet<string>;
  /** Targets the person the caller acts for may not edit. */
  personLacks?: ReadonlySet<string>;
}

/** The one decision. Pure. The strictest of the operation's decision and the agent boundary. */
export function decideKortixOperation(input: KortixRuleInput): KortixRuleDecision {
  const decision = decideOperation(input);
  const boundary = input.boundary
    ? decideAgentBoundary({ projectPolicies: input.projectPolicies, setPolicies: input.setPolicies, connectorPolicies: input.connectorPolicies, boundary: input.boundary })
    : null;
  return boundary && STRICTNESS[boundary.action] > STRICTNESS[decision.action] ? boundary : decision;
}

const STRICTNESS: Record<PolicyAction, number> = { always_run: 0, require_approval: 1, block: 2 };

/** The rule a list holds for one boundary key (`kortix.@self`, `kortix.@agents.sales`). */
function boundaryRule(policies: readonly Policy[], key: string): PolicyAction | undefined {
  return policies.find((policy) => policy.match.toLowerCase() === key)?.action;
}

/**
 * Whose config a write changes. Its own runs by default; another agent's asks.
 * Read like a tool's rules: the workspace's rules first, then the agent's rule
 * set, then the connector's base rules; in each, a rule for the agent by name
 * before the one for every agent. The strictest over every target decides.
 */
export function decideAgentBoundary(input: {
  projectPolicies: readonly Policy[];
  setPolicies?: readonly Policy[] | null;
  connectorPolicies?: readonly Policy[];
  boundary: AgentBoundaryInput;
}): KortixRuleDecision | null {
  const boundary = input.boundary;
  if (boundary.targets.length === 0) return null;
  // A workspace rule names the connector (`kortix.@agents`); a rule in the
  // agent's set or the connector's base rules does not (`@agents`), like a tool rule.
  const lists: [readonly Policy[], string][] = [
    [input.projectPolicies, `${KORTIX_CONNECTOR_SLUG}.`],
    [input.setPolicies ?? [], ''],
    [input.connectorPolicies ?? [], ''],
  ];
  let worst: PolicyAction = 'always_run';
  for (const target of new Set(boundary.targets)) {
    const own = target === boundary.caller;
    // A relation (editor, owner, or editor on every agent; apps/api/src/access/)
    // allows the write; only a rule naming this agent can tighten it. Without
    // one, a write to another agent asks unless a rule decides.
    const related = own || boundary.related?.has(target) === true;
    const keys = own ? ['@self'] : related ? [`@agents.${target.toLowerCase()}`] : [`@agents.${target.toLowerCase()}`, '@agents'];
    let decided: PolicyAction | undefined;
    for (const [list, prefix] of lists) {
      for (const key of keys) decided ??= boundaryRule(list, `${prefix}${key}`);
      if (decided) break;
    }
    decided ??= related ? 'always_run' : 'require_approval';
    // Delegation: the person the agent acts for may not make this change.
    if (boundary.personLacks?.has(target) && STRICTNESS[decided] < STRICTNESS.require_approval) decided = 'require_approval';
    if (STRICTNESS[decided] > STRICTNESS[worst]) worst = decided;
  }
  return { action: worst, source: 'boundary' };
}

function decideOperation(input: KortixRuleInput): KortixRuleDecision {
  const { operation } = input;
  if (operation.exposure === 'human') return { action: 'block', source: 'exposure' };
  const workspace = workspaceRules(input);
  // The guards below only tighten: a block from the workspace's own rules wins over their ask.
  if (input.trust === 'untrusted') {
    const untrusted = untrustedDecision(operation);
    if (untrusted?.action === 'block') return untrusted;
    if (untrusted) return workspace.action === 'block' ? workspace : untrusted;
  }
  if (alwaysAsks(operation)) {
    return workspace.action === 'block' ? workspace : { action: 'require_approval', source: 'always_ask' };
  }
  return workspace;
}

/**
 * The decision with the rules switched off (`KORTIX_AGENT_RULES=0`): what the
 * handlers checked before the gate. People-only operations and actions only a
 * person may take are blocked (never asked); a `kortix_permissions` list
 * allows its actions only. No rule, rule set, trust or hold is read. Pure.
 *
 * A safety switch for the rollout, to be deleted with `KORTIX_AGENT_RULES`
 * once the rules have run clean (work/kortix-surface/README.md, "Retire the
 * old system"). Never build a feature on it.
 */
export function decideListOnly(operation: Operation, grant: AgentGrant | null): KortixRuleDecision {
  if (operation.exposure === 'human' || alwaysAsks(operation)) return { action: 'block', source: 'exposure' };
  if (grant && grant.permissions !== 'all') {
    return { action: agentListAllows(grant, operation.action) ? 'always_run' : 'block', source: 'agent_permissions' };
  }
  return { action: 'always_run', source: 'default' };
}

/** The workspace's own rules: project rules, the agent's set or list, the base rules, else allow. */
function workspaceRules(input: KortixRuleInput): KortixRuleDecision {
  const { operation } = input;
  const scoped = (policies: { project?: Policy[]; set?: Policy[] | null; connector?: Policy[] }) =>
    resolveEffectiveRule({
      fullPath: `${KORTIX_CONNECTOR_SLUG}.${operation.id}`,
      relPath: operation.id,
      projectPolicies: policies.project ?? [],
      setPolicies: policies.set ?? undefined,
      setMissing: policies.set === null,
      connectorPolicies: policies.connector ?? [],
      risk: 'read',
      defaultMode: 'allow_all',
      args: input.args ?? null,
      argsAvailable: input.argsAvailable ?? false,
    });

  const first = scoped({ project: input.projectPolicies.filter(isKortixPolicy), set: input.setPolicies });
  if (first.source === 'project' || first.source === 'policy_set') {
    return { action: first.action, source: first.source, ...(first.rule ? { rule: first.rule } : {}) };
  }

  if (input.setPolicies === undefined && input.grant && input.grant.permissions !== 'all') {
    const listed = agentListAllows(input.grant, operation.action);
    return { action: listed ? 'always_run' : 'block', source: 'agent_permissions' };
  }

  const base = scoped({ connector: input.connectorPolicies });
  if (base.source === 'connector') {
    return { action: base.action, source: 'connector', ...(base.rule ? { rule: base.rule } : {}) };
  }
  return { action: asksByDefault(operation) ? 'require_approval' : 'always_run', source: 'default' };
}

/**
 * Writes that change the rules governing agents, or share a credential with a
 * person: an agent may propose one, and a person always approves it. No list
 * or rule turns it into Allow (a rule may still Block), so an agent never
 * loosens the rules it runs under. Grants an agent passes on within its own
 * authority (`agents.scope.set`, `secrets.grant`) are capped by their
 * handlers' non-escalation check (`assertNoGrantEscalation`) instead.
 */
const GOVERNANCE_OPERATIONS: ReadonlySet<string> = new Set([
  'connectors.policies.set',
  'connectors.workspace_policies.set',
  'connectors.policy_sets.set',
  'connectors.policy_sets.rename',
  'connectors.policy_sets.delete',
  'connectors.sensitive.set',
  'secret_resources.grants.set',
  // Who has access to what: an agent proposes, a person decides.
  'relations.grant',
  'relations.revoke',
]);

/** HUMAN_ONLY actions and governance writes: Ask, or Block by a rule, never Allow. */
export function alwaysAsks(operation: Operation): boolean {
  return isHumanOnlyAction(operation.action) || GOVERNANCE_OPERATIONS.has(operation.id);
}

/**
 * Workspace administration: who and what is in the workspace and how it is
 * configured. A write here asks a person unless a rule or the agent's list
 * says otherwise; every read, and every write of ordinary work (sessions,
 * files, triggers, automations, apps, artifacts, reviews, git, skills,
 * secrets, connector setup and account sharing, which an agent does exactly
 * as its person does), runs. Saving a secret and binding a channel
 * thread are what agents do all day; a secret request already goes to a person.
 * (Marko, 2026-12-03: reads allow by default, sensitive writes ask.)
 */
const ADMIN_ACTIONS: ReadonlySet<string> = new Set([
  'account.write',
  'account.delete',
  'capture.manage',
  'project.create',
  'project.write',
  'project.delete',
  'project.settings.write',
  'project.members.manage',
  'project.gateway.budget.set',
  'project.gateway.keys.manage',
  'project.credentials.issue',
  'project.sandbox.write',
  'project.model.write',
  'project.app.admin',
  'project.config.automerge',
]);
const ADMIN_PREFIXES = ['member.', 'group.', 'role.', 'policy.', 'token.'];
/** Operations under an administration action that are an agent's own work. */
const WORK_OPERATION_PREFIXES = ['automations.'];

/** True for a write that administers the workspace (`ADMIN_ACTIONS`): its default is Ask. */
export function asksByDefault(operation: Operation): boolean {
  if (operation.method === 'GET' || operation.method === 'HEAD') return false;
  if (WORK_OPERATION_PREFIXES.some((prefix) => operation.id.startsWith(prefix))) return false;
  const action = toLegacyAction(operation.action);
  return ADMIN_ACTIONS.has(action) || ADMIN_PREFIXES.some((prefix) => action.startsWith(prefix));
}
