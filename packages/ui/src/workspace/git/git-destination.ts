/**
 * Where a workspace's repository goes when it leaves Kortix-managed Git: one
 * provider, one connection, and either an existing repository or a new one.
 *
 * Shared by the migrate dialog (Workspace settings › Git, Security › Data
 * boundary) and Advanced on `/workspaces/new`. Pure, so the rules that gate
 * the one action are tested without a DOM.
 */

import type { GitHostingProvider, GitHostingProviderStatus } from '@kortix/sdk';

export const GIT_PROVIDERS: readonly GitHostingProvider[] = ['github', 'gitlab', 'bitbucket'];

export const PROVIDER_LABEL: Record<GitHostingProvider, string> = {
  github: 'GitHub',
  gitlab: 'GitLab',
  bitbucket: 'Bitbucket',
};

export type RepositoryMode = 'existing' | 'new';

export interface GitDestination {
  provider: GitHostingProvider;
  /** The OAuth connection (`listGitHostingProviders`). Null until connected. */
  connectionId: string | null;
  mode: RepositoryMode;
  /** `existing`: the picked repository. */
  repository: { full_name: string; clone_url: string } | null;
  /** `new`: the repository name to create. */
  newName: string;
}

export function emptyDestination(provider: GitHostingProvider): GitDestination {
  return { provider, connectionId: null, mode: 'existing', repository: null, newName: '' };
}

/**
 * What a provider row can do here.
 *
 * - `unavailable`: the instance has no OAuth app for it (an operator adds one).
 * - `app`: GitHub without its OAuth app, reached through the Kortix GitHub App
 *   instead (the migrate dialog only).
 * - `no-workspace`: connections belong to a workspace and there is none yet.
 * - `disconnected` / `connected`: the OAuth flow.
 */
export type ProviderAvailability = 'unavailable' | 'app' | 'no-workspace' | 'disconnected' | 'connected';

export function providerAvailability(
  provider: GitHostingProvider,
  status: GitHostingProviderStatus | undefined,
  options: { hasWorkspace: boolean; githubAppFallback: boolean },
): ProviderAvailability {
  // ponytail: the provider list is workspace-scoped, so without a workspace an
  // unconfigured provider also reads "connect after create"; an instance-wide read fixes it.
  if (!options.hasWorkspace) return 'no-workspace';
  if (!status?.configured) {
    return provider === 'github' && options.githubAppFallback ? 'app' : 'unavailable';
  }
  return status.connected && status.connection_id ? 'connected' : 'disconnected';
}

/** GitHub, GitLab and Bitbucket all accept letters, digits, `.`, `-`, `_`. */
const REPOSITORY_NAME = /^[A-Za-z0-9._-]{1,100}$/;

export function validRepositoryName(name: string): boolean {
  const trimmed = name.trim();
  return REPOSITORY_NAME.test(trimmed) && trimmed !== '.' && trimmed !== '..';
}

/** Whether the destination names everything the one action needs. */
export function destinationReady(destination: GitDestination | null): boolean {
  if (!destination?.connectionId) return false;
  return destination.mode === 'existing'
    ? Boolean(destination.repository?.clone_url)
    : validRepositoryName(destination.newName);
}

/** The `git` field of `POST /projects/provision` (the parent workspace resolves the connection). */
export function provisionGit(destination: GitDestination, sourceWorkspaceId: string) {
  const base = {
    source_workspace_id: sourceWorkspaceId,
    provider: destination.provider,
    connection_id: destination.connectionId ?? '',
  };
  return destination.mode === 'existing'
    ? { ...base, repository: { clone_url: destination.repository?.clone_url ?? '' } }
    : { ...base, create: { name: destination.newName.trim() } };
}
