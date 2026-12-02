/**
 * An agent's access to one account: Read access, Full access, or its own
 * picks (Customize…). Each is a rule set on the connector:
 *
 *   read-access   shared by every agent with Read access (template `read_access`)
 *   full-access   shared by every agent with Full access (template `full_access`)
 *   <agent>-<account>   one agent's own picks on one account
 *
 * Its own picks are the tools that always run; every other tool asks first
 * (`*` last). A workspace rule still wins over every level, and a role still
 * caps what an agent reaches in Kortix.
 */
import type { ConnectorPolicyRule } from '@kortix/sdk';

import { agentRuleSetName } from '../connectors/detail/connector-tools';

export const READ_ACCESS_SET = 'read-access';
export const FULL_ACCESS_SET = 'full-access';

export type AccessLevel = 'read' | 'full' | 'custom';

/** The rule set of a preset level. */
export function presetSetName(level: Exclude<AccessLevel, 'custom'>): string {
  return level === 'read' ? READ_ACCESS_SET : FULL_ACCESS_SET;
}

/** The level a row's rule set stands for. Null: the workspace's rules, or a set named by hand. */
export function levelOfSet(policySet: string | null, agent: string, account: string | null): AccessLevel | null {
  if (policySet === READ_ACCESS_SET) return 'read';
  if (policySet === FULL_ACCESS_SET) return 'full';
  if (policySet && policySet === customSetName(agent, account)) return 'custom';
  return null;
}

/** The set of one agent's own picks on one account (no account: Kortix). */
export function customSetName(agent: string, account: string | null): string {
  const base = agentRuleSetName(agent);
  if (!account) return base;
  const slug = account
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return slug ? `${base}-${slug}` : base;
}

/** The rules of own picks: each picked tool runs, every other tool asks. */
export function customPolicies(allowed: Iterable<string>): ConnectorPolicyRule[] {
  return [...[...allowed].map((match) => ({ match, action: 'always_run' as const })), { match: '*', action: 'require_approval' }];
}

/** The tools a set lets run without asking. `all` when a `*` rule runs everything. */
export function allowedTools(policies: readonly ConnectorPolicyRule[]): Set<string> | 'all' {
  const allowed = new Set<string>();
  for (const rule of policies) {
    if (rule.match === '*') return rule.action === 'always_run' ? 'all' : allowed;
    if (rule.action === 'always_run' && !rule.conditions?.length) allowed.add(rule.match);
  }
  return allowed;
}
