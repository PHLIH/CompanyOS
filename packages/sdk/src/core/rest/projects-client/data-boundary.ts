import { backendApi } from '../../http/api-client';
import { unwrap } from './shared';

/**
 * EU data boundary: one switch per account. While `boundary` is `'eu'`, every
 * feature that would send the account's data outside the EU answers 403 with a
 * {@link DataBoundaryRefusal} body.
 */
export type DataBoundary = 'eu';

/** A feature a data boundary refuses. Clients may branch on it. */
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

export interface DataBoundaryPart {
  id: 'hosting' | 'workspace_config' | 'sandboxes' | 'models' | 'connectors' | 'channels' | 'web_search' | 'push_notifications';
  name: string;
  /** `in_eu`: runs in the EU. `blocked`: refused while the boundary is on. `open`: still outside the EU. */
  state: 'in_eu' | 'blocked' | 'open';
  detail: string;
}

export interface DataBoundaryBlocker {
  id: 'files_region' | 'channel' | 'connector' | 'sandbox';
  message: string;
}

export interface DataBoundaryStatus {
  /** `'eu'` while the account keeps its data in the EU; null = no boundary. */
  boundary: DataBoundary | null;
  /** True when the boundary is on and no part is still outside the EU. */
  complete: boolean;
  parts: DataBoundaryPart[];
  /** What must go before the boundary can turn on. Empty while it is on. */
  blockers: DataBoundaryBlocker[];
  /** True when the caller may turn the boundary on or off (account.write). */
  can_change: boolean;
}

/** The 403 body of a feature the boundary refused. */
export interface DataBoundaryRefusal {
  error: string;
  code: 'data_boundary';
  boundary: DataBoundary;
  feature: DataBoundaryFeature;
}

/** The account's data boundary, where each part of its data is, and what blocks turning it on. */
export async function getAccountDataBoundary(accountId: string) {
  return unwrap(await backendApi.get<DataBoundaryStatus>(`/accounts/${accountId}/data-boundary`));
}

/**
 * Turn the boundary on (`'eu'`) or off (`null`). Needs account.write (owners
 * and admins by default). Turning it on rejects with status 409
 * `data_boundary_blocked` while the account still has Files outside the EU, a
 * connected chat channel, or a Composio or Pipedream connection; the body
 * lists them as `blockers`.
 */
export async function setAccountDataBoundary(accountId: string, boundary: DataBoundary | null) {
  return unwrap(
    await backendApi.patch<DataBoundaryStatus>(`/accounts/${accountId}/data-boundary`, { boundary }, { showErrors: false }),
  );
}

/** True when `body` is the 403 answer of a feature the data boundary refused. */
export function isDataBoundaryRefusal(body: unknown): body is DataBoundaryRefusal {
  return typeof body === 'object' && body !== null && (body as { code?: unknown }).code === 'data_boundary';
}
