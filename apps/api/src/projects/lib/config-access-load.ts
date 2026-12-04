/** The relations a workspace's current kortix.yaml declares (`./config-access.ts`), for the access model's reads. */
import { declaredAccess, type DeclaredAccess } from './config-access';
import { loadProjectRow } from './project-access';
import { loadConfigWithFilesCached } from './project-resources';

/** The saved config, reused for up to 20 s. Empty when it cannot be read: a declaration then grants nothing. */
export async function loadDeclaredAccess(workspaceId: string): Promise<DeclaredAccess[]> {
  const row = await loadProjectRow(workspaceId).catch(() => null);
  if (!row) return [];
  const config = await loadConfigWithFilesCached(row).catch(() => null);
  return config ? declaredAccess(config.manifest ?? {}, workspaceId) : [];
}
