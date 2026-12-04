'use client';

/**
 * A GitHub repository reached through the Kortix GitHub App: its URL, the
 * person's GitHub verification (a short-lived user proof, never stored), and
 * the App installation on the repository's owner.
 *
 * Shared by Change repository and by Migrate repository when the instance has
 * no GitHub OAuth app.
 */

import { listLinkableGitHubInstallations, type LinkableGitHubInstallation } from '@kortix/sdk';
import { useState } from 'react';

import { useTranslations } from '../../i18n';
import { requestGitHubUserProof } from '../../internal/lib/github-user-proof';
import { Button } from '../../primitives/button';
import { Input } from '../../primitives/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../../primitives/select';
import { errorToast } from '../../primitives/toast';

export interface GitHubAppRepository {
  repoUrl: string;
  proof: string;
  installations: LinkableGitHubInstallation[];
  installationId: string;
}

export const EMPTY_GITHUB_APP_REPOSITORY: GitHubAppRepository = {
  repoUrl: '',
  proof: '',
  installations: [],
  installationId: '',
};

/** The lowercased owner of `https://github.com/<owner>/<repo>`, or undefined. */
export function githubRepoOwner(repoUrl: string): string | undefined {
  return repoUrl.trim().match(/^https:\/\/github\.com\/([^/]+)\/[^/]+\/?$/i)?.[1]?.toLowerCase();
}

/** Whether the value names a repository, a verification and an installation on its owner. */
export function githubAppRepositoryReady(value: GitHubAppRepository): boolean {
  const owner = githubRepoOwner(value.repoUrl);
  return (
    Boolean(owner && value.proof) &&
    value.installations.some(
      (installation) =>
        installation.installation_id === value.installationId && installation.owner_login?.toLowerCase() === owner,
    )
  );
}

export function GitHubAppRepositoryFields({
  accountId,
  value,
  onChange,
  disabled = false,
}: {
  accountId: string;
  value: GitHubAppRepository;
  onChange: (next: GitHubAppRepository) => void;
  disabled?: boolean;
}) {
  const tRepo = useTranslations('repositoryChange');
  const [verifying, setVerifying] = useState(false);
  const owner = githubRepoOwner(value.repoUrl);
  const available = value.installations.filter((installation) => installation.owner_login?.toLowerCase() === owner);

  const verify = async () => {
    setVerifying(true);
    try {
      const proof = await requestGitHubUserProof();
      const result = await listLinkableGitHubInstallations({ account_id: accountId, github_user_token: proof });
      onChange({
        ...value,
        proof,
        installations: result.installations,
        installationId:
          result.installations.find((installation) => installation.owner_login?.toLowerCase() === owner)
            ?.installation_id ?? '',
      });
    } catch (error) {
      errorToast(error instanceof Error ? error.message : tRepo('verifyError'));
    } finally {
      setVerifying(false);
    }
  };

  return (
    <>
      <div className="space-y-2">
        <label htmlFor="replacement-repo-url" className="text-sm font-medium">
          {tRepo('newUrl')}
        </label>
        <Input
          id="replacement-repo-url"
          value={value.repoUrl}
          onChange={(event) => onChange({ ...value, repoUrl: event.target.value })}
          placeholder="https://github.com/owner/repository"
          autoComplete="off"
          disabled={disabled}
        />
      </div>
      <div className="space-y-2">
        <Button variant="outline" size="sm" onClick={verify} disabled={verifying || disabled}>
          {verifying ? tRepo('verifying') : value.proof ? tRepo('verifyAgain') : tRepo('verify')}
        </Button>
        {value.proof && available.length === 0 ? (
          <p className="text-muted-foreground text-xs">{tRepo('noInstallation')}</p>
        ) : null}
        {available.length > 0 ? (
          <Select value={value.installationId} onValueChange={(installationId) => onChange({ ...value, installationId })}>
            <SelectTrigger aria-label={tRepo('installation')}>
              <SelectValue placeholder={tRepo('selectInstallation')} />
            </SelectTrigger>
            <SelectContent>
              {available.map((installation) => (
                <SelectItem key={installation.installation_id} value={installation.installation_id}>
                  {installation.owner_login ?? installation.installation_id}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        ) : null}
      </div>
    </>
  );
}
