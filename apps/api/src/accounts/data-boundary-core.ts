/**
 * The light half of the EU data boundary (accounts/data-boundary.ts): the
 * types, the refusal body, and the reads. It imports no channel or feature
 * module, so the LLM gateway's hot path (llm-gateway/hooks.ts,
 * resolve-candidates.ts) and any other gate can read the boundary without
 * loading the channel graph. Status, blockers and the switch stay in
 * accounts/data-boundary.ts, which re-exports this module.
 */
import { eq } from 'drizzle-orm';

import { db } from '../shared/db';
import { errorChain } from '../shared/error-cause';
import { accountsView, projectsView } from '../workspaces/rows';

export type DataBoundary = 'eu';

export const DATA_BOUNDARY_CODE = 'data_boundary';

/** The features a data boundary refuses. Stable ids: clients branch on them. */
export type DataBoundaryFeature =
  | 'kortix_models'
  | 'subscription_login'
  | 'custom_provider'
  | 'non_eu_model'
  | 'sandbox_region'
  | 'sandbox_provider'
  | 'connectors'
  | 'channels'
  | 'web_search'
  | 'push_notifications';

const FEATURE_NAMES: Record<DataBoundaryFeature, string> = {
  kortix_models: 'Kortix models',
  subscription_login: 'Claude and ChatGPT subscription logins',
  custom_provider: 'Custom model providers',
  non_eu_model: 'This model provider',
  sandbox_region: 'Sandboxes outside the EU',
  sandbox_provider: 'This sandbox provider',
  connectors: 'Composio and Pipedream connectors',
  channels: 'Chat channels',
  web_search: 'Web search and page fetch',
  push_notifications: 'Push notifications',
};

export interface DataBoundaryRefusalBody {
  error: string;
  code: typeof DATA_BOUNDARY_CODE;
  boundary: DataBoundary;
  feature: DataBoundaryFeature;
}

/** The 403 body of every refusal. `error` is the sentence a person reads. */
export function dataBoundaryRefusal(feature: DataBoundaryFeature): DataBoundaryRefusalBody {
  return {
    error:
      `${FEATURE_NAMES[feature]} would send data outside the EU, and this account keeps its data in the EU ` +
      '(EU data boundary). An account admin can change this in Workspace settings → Settings → Security.',
    code: DATA_BOUNDARY_CODE,
    boundary: 'eu',
    feature,
  };
}

/** Thrown by a service that refuses; routes answer `status` with `body`. */
export class DataBoundaryError extends Error {
  readonly status = 403 as const;
  readonly body: DataBoundaryRefusalBody;
  constructor(feature: DataBoundaryFeature) {
    const body = dataBoundaryRefusal(feature);
    super(body.error);
    this.name = 'DataBoundaryError';
    this.body = body;
  }
}

/**
 * The SQLSTATE the database write guard raises (migration
 * 20261202205151102_data_boundary_write_guard): a Composio or Pipedream
 * connection, a chat channel install, or Files outside the home region,
 * written while the switch is on. DETAIL names the refused feature.
 */
export const DATA_BOUNDARY_SQLSTATE = 'KB001';

/** The feature a database write guard refused, or null for any other error. */
export function dataBoundaryFeatureOfDatabaseError(error: unknown): DataBoundaryFeature | null {
  for (const node of errorChain(error, 8)) {
    if (node.code !== DATA_BOUNDARY_SQLSTATE) continue;
    const detail = typeof node.detail === 'string' ? node.detail : '';
    return detail in FEATURE_NAMES ? (detail as DataBoundaryFeature) : 'connectors';
  }
  return null;
}

function asBoundary(value: string | null | undefined): DataBoundary | null {
  return value === 'eu' ? 'eu' : null;
}

/** The account's boundary, or null. Read fresh: callers decide access with it. */
export async function accountDataBoundary(accountId: string): Promise<DataBoundary | null> {
  if (!accountId) return null;
  const [row] = await db
    .select({ boundary: accountsView.dataBoundary })
    .from(accountsView)
    .where(eq(accountsView.accountId, accountId))
    .limit(1);
  return asBoundary(row?.boundary);
}

/** The boundary of the account that owns `projectId`, or null. */
export async function projectDataBoundary(projectId: string): Promise<DataBoundary | null> {
  if (!projectId) return null;
  const [row] = await db
    .select({ boundary: accountsView.dataBoundary })
    .from(projectsView)
    .innerJoin(accountsView, eq(accountsView.accountId, projectsView.accountId))
    .where(eq(projectsView.projectId, projectId))
    .limit(1);
  return asBoundary(row?.boundary);
}

/** Throws {@link DataBoundaryError} when the account has a boundary. */
export async function assertNoAccountDataBoundary(accountId: string, feature: DataBoundaryFeature): Promise<void> {
  if (await accountDataBoundary(accountId)) throw new DataBoundaryError(feature);
}

/** Throws {@link DataBoundaryError} when the project's account has a boundary. */
export async function assertNoProjectDataBoundary(projectId: string, feature: DataBoundaryFeature): Promise<void> {
  if (await projectDataBoundary(projectId)) throw new DataBoundaryError(feature);
}
