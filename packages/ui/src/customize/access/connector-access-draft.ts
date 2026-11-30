/**
 * The editable rows of one agent × connector: each account it runs as, its
 * rule set, and which one is the default. Pure, so the panel stays a view.
 */
import type { AccessConnector, AgentConnectorAccessCell, AgentConnectorAccessInput } from '@kortix/sdk';

export interface AccessDraftRow {
  /** Null on a built-in connector: it runs as its caller. */
  connection_id: string | null;
  label: string;
  /** Null = the connector's base rules. */
  policy_set: string | null;
  default: boolean;
}

/** The rows to edit: what the agent has now, or what kortix.yaml gives it. */
export function draftFromCell(connector: AccessConnector, cell: AgentConnectorAccessCell): AccessDraftRow[] {
  if (connector.built_in) return [{ connection_id: null, label: '', policy_set: cell.policy_set, default: true }];
  if (!cell.granted) return [];
  return cell.accounts.map((account) => ({
    connection_id: account.connection_id,
    label: account.label,
    policy_set: account.policy_set,
    default: account.default,
  }));
}

/** The connector's accounts the draft does not hold yet. */
export function addableAccounts(connector: AccessConnector, draft: readonly AccessDraftRow[]): AccessConnector['available_accounts'] {
  const held = new Set(draft.map((row) => row.connection_id));
  return connector.available_accounts.filter((account) => !held.has(account.connection_id));
}

/** The draft with exactly one default. */
export function withDefault(draft: readonly AccessDraftRow[], connectionId: string | null): AccessDraftRow[] {
  return draft.map((row) => ({ ...row, default: row.connection_id === connectionId }));
}

export function draftToInput(draft: readonly AccessDraftRow[]): AgentConnectorAccessInput[] {
  return draft.map((row) => ({ connection_id: row.connection_id, policy_set: row.policy_set, default: row.default }));
}
