'use client';

import { useFeatureFlag } from '@kortix/sdk/react';

import { useProjectContext } from './context';

/** A config volume version id: `vc_` and 26 ULID characters, as the API's `VOLUME_VERSION_ID`. A git commit id is hex. */
const CONFIG_VERSION_ID = /^vc_[0-9A-HJKMNP-TV-Z]{26}$/;

/** True for a config volume version id (`vc_…`), false for a git commit id. */
export function isConfigVersionId(id: string | null | undefined): boolean {
  return !!id && CONFIG_VERSION_ID.test(id);
}

/**
 * The short label of a version, as the API answers `short_hash`: `vc_` and the
 * id's last 7 characters for a config volume version (its first characters are
 * its save time, shared by versions saved close together), the first 7 for a
 * git commit.
 */
export function shortVersionLabel(id: string): string {
  return isConfigVersionId(id) ? `vc_${id.slice(-7)}` : id.slice(0, 7);
}

/**
 * The workspace serves its config from its config volume: the
 * `config_volume` flag is on. Once the volume holds its first version (the
 * import), the file routes read versions, not branches, and refuse every file
 * write. False until the project row answers.
 */
export function useConfigVolumeServed(): boolean {
  const ctx = useProjectContext();
  return useFeatureFlag(ctx?.projectId, 'config_volume').enabled;
}
